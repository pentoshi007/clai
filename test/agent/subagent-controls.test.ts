import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import { runSubagentTool } from "../../src/agent/subagents/tools.js";
import type { SubagentWorkerInput } from "../../src/agent/subagents/types.js";
import { FileSubagentStore } from "../../src/store/subagents.js";
import { canonicalNameFor, wireNameFor } from "../../src/tools/definitions.js";
import { retiredToolGuidance } from "../../src/tools/retired-tools.js";
import { SubagentInbox } from "../../src/agent/turn/subagent-inbox.js";
import type { ToolCall } from "../../src/types.js";
import { useSubagentProject } from "../helpers/subagent-project-hooks.js";

const assignment = { title: "Inspect route", prompt: "Check routing for /account", cwd: useSubagentProject(), provider: "openai" as const, model: "test" };
const signal = new AbortController().signal;
const call = (manager: SubagentManager, name: string, args: ToolCall["args"], mode = "agent") =>
  runSubagentTool({ name: `subagent.${name}`, args }, { ...assignment, manager, mode }, signal);

const nextAttempt = (id: string, attempt: number) => ({ id, attempt });

function readOutput(output: string): unknown {
  return JSON.parse(output.slice(output.indexOf("\n") + 1));
}

function controlled() {
  const attempts: { input: SubagentWorkerInput; settle: (report: string) => void }[] = [];
  const manager = new SubagentManager("controls", { worker: (input) => new Promise((settle) => attempts.push({ input, settle })) });
  manager.setEnabled(true);
  return { manager, attempts };
}

async function waitForWorker(attempts: ReturnType<typeof controlled>["attempts"], count: number): Promise<void> {
  await vi.waitFor(() => expect(attempts).toHaveLength(count));
}

function archive(manager: SubagentManager, id: string, attempts: ReturnType<typeof controlled>["attempts"]): void {
  manager.dispose();
  for (const attempt of attempts) attempt.settle(`Ended ${id}`);
}

describe("parent subagent lifecycle tools", () => {
  it("routes restart under its canonical and native names, not as a retired tool", () => {
    expect(retiredToolGuidance("subagent.restart")).toBeUndefined();
    expect(canonicalNameFor(wireNameFor("subagent.restart"))).toBe("subagent.restart");
  });

  it("stops a live child, resumes its checkpoint after settlement, and rejects stale controls", async () => {
    const { manager, attempts } = controlled();
    const child = manager.start(assignment);
    const { id } = child;
    try {
      await waitForWorker(attempts, 1);
      const checkpoint = { messages: [{ role: "user" as const, content: "retained checkpoint" }] };
      attempts[0]!.input.saveCheckpoint!(checkpoint);
      const stop = await call(manager, "stop", nextAttempt(id, 1));
      expect(readOutput(stop.output)).toMatchObject({ id, attempt: 1, status: "stopping" });
      expect(attempts[0]!.input.signal.aborted).toBe(true);
      expect((await call(manager, "restart", nextAttempt(id, 1))).ok).toBe(false);
      attempts[0]!.settle("Late output");
      expect(await manager.wait(id)).toMatchObject({ status: "stopped", report: undefined });
      const restarted = await call(manager, "restart", nextAttempt(id, 1));
      expect(readOutput(restarted.output)).toMatchObject({ id, attempt: 2, status: "running", recovery: "exact" });
      await waitForWorker(attempts, 2);
      expect(attempts[1]!.input.checkpoint).toEqual(checkpoint);
      for (const action of ["restart", "stop"]) {
        const stale = await call(manager, action, nextAttempt(id, 1));
        expect(stale).toMatchObject({ ok: false, output: expect.stringContaining("Stale attempt") });
      }
      attempts[0]!.input.emit({ kind: "tool", text: "stale response" });
      attempts[1]!.settle("Verified resumed result");
      expect(await manager.wait(id)).toMatchObject({ status: "completed", attempt: 2, report: "Verified resumed result" });
      expect(JSON.stringify(manager.get(id))).not.toContain("stale response");
      expect(manager.pendingResults().map((run) => run.attempt)).toEqual([1, 2]);
    } finally {
      archive(manager, id, attempts);
    }
  });

  it.each(["developer", "hacker"] as const)("reuses a complete private prefix only for the same identity (%s)", async identity => {
    const { manager, attempts } = controlled();
    const { id } = manager.start(assignment);
    try {
      await waitForWorker(attempts, 1);
      const route = { provider: assignment.provider, model: assignment.model };
      const messages = [{ role: "system", content: "stable" }, { role: "user", content: "assignment" }, { role: "assistant", content: "report" }] as const;
      attempts[0]!.input.saveCheckpoint!({ identity, route, messages, finished: true });
      attempts[0]!.settle("Report");
      await manager.wait(id);
      const followup = { prompt: "Confirm only the owner" };
      const next = manager.restart(id, followup, { attempt: 1 });
      await waitForWorker(attempts, 2);
      expect(next.recovery).toBe(identity === "developer" ? "exact" : "history");
      expect(attempts[1]!.input.checkpoint?.messages).toEqual(identity === "developer" ? messages : undefined);
      expect(attempts[1]!.input.followup).toEqual(followup);
    } finally {
      archive(manager, id, attempts);
    }
  });

  it("uses bounded retained history for related follow-ups and clears it for a fresh restart", async () => {
    const { manager, attempts } = controlled();
    const { id } = manager.start(assignment);
    try {
      await waitForWorker(attempts, 1);
      attempts[0]!.input.saveCheckpoint!({ messages: [{ role: "user", content: "Initial model transcript" }], finished: true });
      attempts[0]!.settle("Verified original findings");
      await manager.wait(id);
      const next = { id, message: "Confirm /account route ownership", context: "No change to the route" };
      expect((await call(manager, "send", next)).ok).toBe(true);
      await waitForWorker(attempts, 2);
      expect(attempts[1]!.input).toMatchObject({ followup: { prompt: next.message }, run: { id, prompt: assignment.prompt, cwd: assignment.cwd } });
      expect(attempts[1]!.input.run.lastKnownSummary?.report).toBe("Verified original findings");
      expect(attempts[1]!.input.checkpoint).toBeUndefined();
      attempts[1]!.settle("Verified follow-up result");
      await manager.wait(id);
      const restarted = await call(manager, "restart", { ...nextAttempt(id, 2), action: "fresh" });
      expect(readOutput(restarted.output)).toMatchObject({ attempt: 3, recovery: "fresh" });
      await waitForWorker(attempts, 3);
      expect(attempts[2]!.input.run).toMatchObject({ events: [], lastKnownSummary: undefined, followup: undefined, prompt: assignment.prompt });
      expect(attempts[2]!.input.checkpoint).toBeUndefined();
      const messages: import("../../src/types.js").ChatMessage[] = [];
      new SubagentInbox(manager, manager.parentSessionId, messages).prepareInventory();
      const inventory = JSON.parse(messages.at(-1)!.content.split("\n").at(-1)!);
      expect(inventory).toMatchObject([{ attempt: 3 }]);
      expect(inventory).toHaveLength(1);
      expect(manager.get(id, 2)?.report).toBe("Verified follow-up result");
    } finally {
      archive(manager, id, attempts);
    }
  });

  it("rejects malformed requests, other-session IDs, and implementation restarts in ask mode", async () => {
    const saved = { ...assignment, mode: "implement" as const, scope: [join(assignment.cwd, "src")], id: "implementation",
      parentSessionId: "permissions", attempt: 1, status: "completed" as const, events: [], createdAt: 1, updatedAt: 2 };
    const manager = new SubagentManager("permissions", { store: { load: () => [saved], save: vi.fn(), remove: vi.fn() } });
    manager.setEnabled(true);
    try {
      for (const args of [{ id: saved.id }, { id: saved.id, attempt: 0 }, { id: "other-session", attempt: 1 },
        { id: saved.id, attempt: 1, action: "followup" }, { id: saved.id, attempt: 1, action: "unknown" },
        { id: saved.id, attempt: 1, action: "fresh", prompt: "Different assignment" }]) {
        expect((await call(manager, "restart", args)).ok).toBe(false);
      }
      expect(await call(manager, "restart", nextAttempt(saved.id, 1), "ask")).toMatchObject({ ok: false, output: expect.stringContaining("unavailable in ask mode") });
      expect(manager.get(saved.id)?.attempt).toBe(1);
    } finally {
      manager.dispose();
    }
  });

  it("retains redacted tool exchanges after large reports and session reload", async () => {
    const root = await mkdtemp(join(tmpdir(), "subagent-controls-"));
    await mkdir(join(root, "project"));
    const store = new FileSubagentStore(join(root, "history"));
    const manager = new SubagentManager("diagnostics", { store, worker: async ({ emit }) => {
      emit({ kind: "tool", text: "Calling fs.read: src/account.ts" });
      emit({ kind: "tool", text: `Success: src/account.ts:42 ${"x".repeat(2000)} api_key=example-secret` });
      emit({ kind: "assistant", text: "progress".repeat(20_000) });
      emit({ kind: "tool", text: "Calling shell.exec: git status" });
      throw new Error("Provider interrupted");
    } });
    let restored: SubagentManager | undefined;
    try {
      manager.setEnabled(true);
      const { id } = manager.start({ ...assignment, cwd: join(root, "project") });
      expect(await manager.wait(id)).toMatchObject({ status: "error" });
      manager.dispose();
      restored = new SubagentManager("diagnostics", { store });
      const result = await call(restored, "read", { ...nextAttempt(id, 1), view: "tools", limit: 2 });
      expect(result.ok).toBe(true);
      expect(readOutput(result.output)).toMatchObject({ attempt: 1, status: "error", calls: [
        { call: "Calling fs.read: src/account.ts", response: expect.stringContaining("src/account.ts:42") },
        { call: "Calling shell.exec: git status" },
      ] });
      expect(result.output).not.toContain("example-secret");
      expect(result.output).not.toContain("progressprogress");
      expect(result.output.length).toBeLessThan(1200);
      expect(result.subagentReceipt).toBeUndefined();
    } finally {
      restored?.dispose();
      manager.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
});

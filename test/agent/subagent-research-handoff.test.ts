import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import { runSubagentTool } from "../../src/agent/subagents/tools.js";
import type { SubagentPause, SubagentWorker, SubagentWorkerInput } from "../../src/agent/subagents/types.js";
import { SubagentInbox } from "../../src/agent/turn/subagent-inbox.js";
import { createCompactionDurableEnvelopeBuilder } from "../../src/agent/turn/compaction-durable-envelope.js";
import { FileSubagentStore } from "../../src/store/subagents.js";
import type { ChatMessage, ToolCall } from "../../src/types.js";

const assignment = { title: "Route", prompt: "Verify the route", provider: "openai" as const, model: "test", cwd: process.cwd() };
const pause: SubagentPause = { status: "paused", reason: "tool_calls", elapsedMs: 71_000, toolCalls: 150, recentCalls: ["fs.read route.ts", "shell.exec rg api_key=test-key"] };
const summary = "Status: partial\n## Findings\nFound route.\n## Evidence\nroute.ts:1\n## Next steps\nCheck consumer.\n## Coverage gaps\nConsumer not checked.\n" + "Evidence. ".repeat(5000);
const budget = { maxRequestTokens: 2000, estimateTokens: (messages: ChatMessage[]) => messages.reduce((sum, m) => sum + m.content.length, 0) };
const managers: SubagentManager[] = [];

function setup(worker: SubagentWorker, store?: FileSubagentStore) {
  const manager = new SubagentManager("pause-test", { worker, ...(store ? { store } : {}) });
  manager.setEnabled(true);
  managers.push(manager);
  return manager;
}

function control(manager: SubagentManager, tool: string, args: ToolCall["args"]) {
  return runSubagentTool({ name: `subagent.${tool}`, args }, { manager, ...assignment }, new AbortController().signal);
}

function compact(manager: SubagentManager, messages: ChatMessage[]) {
  return createCompactionDurableEnvelopeBuilder({ messages, loadPlan: async () => undefined, getProjectRoot: () => undefined,
    detectPackageManager: () => undefined, getPendingNotifications: () => [], getRunningJobs: () => [], getRecentJobs: () => [], getSubagents: () => manager.list() })();
}

afterEach(() => { for (const manager of managers.splice(0)) manager.dispose(); });

describe("research decision handoff", () => {
  it("delivers a short redacted pause once and preserves the undecided handoff across compaction", async () => {
    const manager = setup(async (input) => { input.saveSummary!(summary); return pause; });
    const prefix: ChatMessage[] = [{ role: "system", content: "stable parent" }, { role: "user", content: "verify route" }];
    const messages = structuredClone(prefix);
    const inbox = new SubagentInbox(manager, manager.parentSessionId, messages);
    const { id } = manager.start(assignment);
    expect(await manager.waitAny()).toMatchObject({ id, status: "paused", pause: { reason: "tool_calls", toolCalls: 150 } });
    inbox.prepareInventory();
    const pages = inbox.prepare(budget);
    expect(pages).toHaveLength(1);
    const notice = pages[0]!.message.content;
    expect(notice).toContain("tool-call checkpoint · 71s · 150 tool calls");
    expect(notice).toContain("fs.read route.ts");
    expect(notice).toContain("subagent.stop");
    expect(notice).toContain("action=followup");
    expect(notice).not.toMatch(/test-key|Evidence\. Evidence|nextOffset/);
    expect(notice.length).toBeLessThan(1100);
    expect(messages.slice(0, 2)).toEqual(prefix);
    expect(inbox.prepare(budget)).toEqual(pages);
    inbox.acknowledge(pages);
    inbox.prepareInventory();
    expect(inbox.prepare(budget)).toEqual([]);
    expect(messages).toHaveLength(4);
    const envelope = await compact(manager, messages);
    expect(envelope).toContain(`(paused, attempt 1, decision pending)`);
    expect(envelope).toContain("150 tool calls");
    expect(envelope).not.toContain("test-key");
    messages.splice(2, 2, { role: "system", content: envelope! });
    expect(inbox.prepare(budget)).toEqual([]);
    messages.pop();
    expect(inbox.prepare(budget)).toHaveLength(1);
    expect(await control(manager, "stop", { id, attempt: 1 })).toMatchObject({ ok: true });
    expect(manager.get(id)).toMatchObject({ status: "stopped", resultAcknowledged: true });
    expect(manager.pendingResults()).toEqual([]);
    expect(new SubagentInbox(manager, manager.parentSessionId, []).prepare(budget)).toEqual([]);
  });

  it("requires direction, keeps the exact checkpoint, and never applies a stale decision to the next slice", async () => {
    const attempts: SubagentWorkerInput[] = [];
    const checkpoint = { messages: [{ role: "system" as const, content: "fixed child prefix" }], nativeTools: true };
    const manager = setup(async (input) => {
      attempts.push(input);
      input.saveCheckpoint!(checkpoint);
      return attempts.length < 3 ? pause : "Route verified";
    });
    const { id } = manager.start(assignment);
    await manager.wait(id);
    const direction = { id, attempt: 1, action: "followup", prompt: "Verify only the consumer in route.ts, then report." };
    expect((await control(manager, "restart", { id, attempt: 1 })).ok).toBe(false);
    expect((await control(manager, "restart", { ...direction, prompt: " " })).ok).toBe(false);
    const decisions = await Promise.all([control(manager, "restart", direction), control(manager, "restart", direction)]);
    expect(decisions.map((decision) => decision.ok)).toEqual([true, false]);
    expect(await manager.wait(id)).toMatchObject({ status: "paused", attempt: 2 });
    expect(attempts[1]).toMatchObject({ checkpoint, followup: { prompt: direction.prompt }, run: { recovery: "exact", prompt: assignment.prompt } });
    expect((await control(manager, "stop", { id, attempt: 1 })).ok).toBe(false);
    expect(manager.pendingResults().map((run) => run.attempt)).toEqual([2]);
    expect((await control(manager, "restart", { ...direction, attempt: 2 })).ok).toBe(true);
    expect(await manager.wait(id)).toMatchObject({ status: "completed", attempt: 3, report: "Route verified" });
    expect(manager.get(id, 1)?.pause).toMatchObject({ reason: "tool_calls", toolCalls: 150 });
    const inbox = new SubagentInbox(manager, manager.parentSessionId, []);
    expect(inbox.prepare(budget).map((page) => page.attempt)).toEqual([3]);
  });

  it("keeps an unconsumed correction across a pause and reload until a directed resume", async () => {
    const root = await mkdtemp(join(tmpdir(), "queued-direction-"));
    try {
      const store = new FileSubagentStore(root);
      const first = setup(async () => pause, store);
      const { id } = first.start(assignment);
      const prompt = "Check the export only.";
      first.steer(id, 1, prompt);
      expect(await first.wait(id)).toMatchObject({ queuedDirection: prompt, status: "paused" });
      first.dispose();
      const worker = vi.fn<SubagentWorker>(async () => "Checked export");
      const restored = setup(worker, store);
      expect(restored.get(id)?.queuedDirection).toBe(prompt);
      expect(worker).not.toHaveBeenCalled();
      expect((await control(restored, "restart", { id, attempt: 1, action: "resume" })).ok).toBe(true);
      expect((await restored.wait(id)).queuedDirection).toBeUndefined();
      expect(worker.mock.calls[0]![0].followup).toEqual({ prompt });
      expect(worker.mock.calls[0]![0].takeDirection?.()).toBeUndefined();
      restored.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("restores paused evidence without executing work or persisting the raw checkpoint", async () => {
    const root = await mkdtemp(join(tmpdir(), "research-decision-"));
    try {
      const store = new FileSubagentStore(root);
      const first = setup(async (input) => {
        input.saveCheckpoint!({ messages: [{ role: "system", content: "private checkpoint only" }] });
        input.emit({ kind: "tool", text: "Success: route.ts:1 verified" });
        return pause;
      }, store);
      const { id } = first.start(assignment);
      await first.wait(id);
      first.acknowledgeResult(id, 1);
      first.dispose();
      const resumed = vi.fn<SubagentWorker>(async () => "Verified from saved evidence");
      const restored = setup(resumed, store);
      expect(restored.get(id)).toMatchObject({ status: "paused", recovery: "history", resultAcknowledged: true, pause: { reason: "tool_calls", toolCalls: 150 } });
      expect(JSON.stringify(restored.get(id))).not.toMatch(/test-key|private checkpoint only/);
      const inbox = new SubagentInbox(restored, restored.parentSessionId, []);
      expect(inbox.prepare(budget)).toHaveLength(1);
      expect(resumed).not.toHaveBeenCalled();
      const result = await control(restored, "restart", { id, attempt: 1, action: "followup", prompt: "Read the caller only, then report." });
      expect(result.ok).toBe(true);
      expect(await restored.wait(id)).toMatchObject({ status: "completed", attempt: 2 });
      expect(resumed.mock.calls[0]![0]).toMatchObject({ checkpoint: undefined, run: { recovery: "history" }, followup: { prompt: expect.stringContaining("caller") } });
      restored.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

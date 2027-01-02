import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claimLedgerFile } from "../../src/agent/subagents/claim-ledger.js";
import { claimRoot } from "../../src/agent/subagents/claims.js";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import { runSubagentTool } from "../../src/agent/subagents/tools.js";
import { processIdentityTracker } from "../../src/os/process-identity.js";
import { FileSubagentStore } from "../../src/store/subagents.js";

const SESSION = "elsewhere-session";
const dirs: string[] = [];
const sleepers: ReturnType<typeof spawn>[] = [];

interface LedgerEntry { readonly pid: number; readonly session: string; readonly id: string; readonly entries: readonly string[] }

function temporary(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "clai-elsewhere-")));
  dirs.push(dir);
  return dir;
}

async function sleeper(): Promise<ReturnType<typeof spawn>> {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  sleepers.push(child);
  await new Promise((resolve) => child.once("spawn", resolve));
  return child;
}

const ledgerOwners = (file: string): LedgerEntry[] => {
  try {
    return (JSON.parse(readFileSync(file, "utf8")) as { owners: LedgerEntry[] }).owners;
  } catch {
    return [];
  }
};

function pendingWorker() {
  const settles: ((report: string) => void)[] = [];
  return { settles, worker: () => new Promise<string>((settle) => settles.push(settle)) };
}

async function storedRun(store: FileSubagentStore, cwd: string): Promise<{ id: string; title: string; file: string }> {
  const { settles, worker } = pendingWorker();
  const first = new SubagentManager(SESSION, { store, worker });
  first.setEnabled(true);
  const { id, title } = first.start({ title: "Survey routes", prompt: "List the routes", cwd, provider: "openai", model: "test" });
  const file = claimLedgerFile(claimRoot(cwd));
  await vi.waitFor(() => expect(ledgerOwners(file)).toEqual([expect.objectContaining({ pid: process.pid, session: SESSION, id, entries: [] })]));
  first.dispose();
  for (const settle of settles) settle("Ended");
  await vi.waitFor(() => expect(ledgerOwners(file)).toEqual([]));
  return { id, title, file };
}

async function foreignOwner(file: string, id: string, title: string): Promise<ReturnType<typeof spawn>> {
  const child = await sleeper();
  const identity = await processIdentityTracker.captureAsync(child.pid!, { refresh: true });
  writeFileSync(file, JSON.stringify({ version: 1, owners: [
    { pid: child.pid, ...(identity ? { identity } : {}), session: SESSION, id, title, entries: [], shared: [] },
  ] }));
  return child;
}

function loaded(store: FileSubagentStore): SubagentManager {
  const manager = new SubagentManager(SESSION, { store, worker: pendingWorker().worker });
  manager.setEnabled(true);
  return manager;
}

afterEach(() => {
  vi.useRealTimers();
  for (const child of sleepers.splice(0)) child.kill();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("runs live in another clai process", () => {
  it("refuses every control action while the other process runs it and keeps subagent.read working", async () => {
    const cwd = temporary();
    const store = new FileSubagentStore(join(temporary(), "history"));
    const { id, title, file } = await storedRun(store, cwd);
    const other = await foreignOwner(file, id, title);
    const manager = loaded(store);
    try {
      await vi.waitFor(() => expect(manager.runningElsewhere(id)).toBe(other.pid));
      const refused = `Subagent "${title}" is running in another clai process (pid ${other.pid}); manage it there or wait until it settles.`;
      expect(() => manager.send(id, { text: "Also list redirects" })).toThrow(refused);
      expect(() => manager.pause(id)).toThrow(refused);
      expect(() => manager.stop(id)).toThrow(refused);
      expect(() => manager.restart(id)).toThrow(refused);
      expect(() => manager.completeReview(id, 1, "accepted")).toThrow(refused);
      await expect(manager.integrate(id, "apply")).rejects.toThrow(refused);
      const context = { title, prompt: "p", cwd, provider: "openai" as const, model: "test", manager, mode: "agent" };
      const signal = new AbortController().signal;
      const stop = await runSubagentTool({ name: "subagent.stop", args: { id, attempt: 1 } }, context, signal);
      expect(stop).toMatchObject({ ok: false, output: expect.stringContaining(refused) });
      const read = await runSubagentTool({ name: "subagent.read", args: { id } }, context, signal);
      expect(read.ok).toBe(true);
      expect(manager.get(id)?.status).toBe("stopped");

      other.kill();
      await new Promise((resolve) => other.once("exit", resolve));
      expect(() => manager.stop(id)).not.toThrow();
      expect(manager.runningElsewhere(id)).toBeUndefined();
    } finally {
      manager.dispose();
    }
  });

  it("clears the mark and shows the stored result once the other process's run settles", async () => {
    const cwd = temporary();
    const store = new FileSubagentStore(join(temporary(), "history"));
    const { id, title, file } = await storedRun(store, cwd);
    const other = await foreignOwner(file, id, title);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const manager = loaded(store);
    try {
      await vi.waitFor(() => expect(manager.runningElsewhere(id)).toBe(other.pid));
      store.save({ ...manager.get(id)!, status: "completed", report: "Status: complete\n## Findings\nThree routes.", error: undefined, updatedAt: Date.now() });
      writeFileSync(file, JSON.stringify({ version: 1, owners: [] }));
      vi.advanceTimersByTime(5_000);
      await vi.waitFor(() => expect(manager.runningElsewhere(id)).toBeUndefined());
      expect(manager.get(id)).toMatchObject({ status: "completed", report: expect.stringContaining("Three routes.") });
      expect(() => manager.send(id, { text: "Thanks" })).not.toThrow(/another clai process/);
    } finally {
      manager.dispose();
    }
  });

  it("does not mark runs whose ledger owner belongs to this process or is gone", async () => {
    const cwd = temporary();
    const store = new FileSubagentStore(join(temporary(), "history"));
    const { id, title, file } = await storedRun(store, cwd);
    const gone = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
    await new Promise((resolve) => gone.once("exit", resolve));
    writeFileSync(file, JSON.stringify({ version: 1, owners: [
      { pid: gone.pid, session: SESSION, id, title, entries: [], shared: [] },
      { pid: process.pid, session: SESSION, id, title, entries: [], shared: [] },
    ] }));
    const manager = loaded(store);
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(manager.runningElsewhere(id)).toBeUndefined();
      expect(() => manager.stop(id)).not.toThrow();
    } finally {
      manager.dispose();
    }
  });
});

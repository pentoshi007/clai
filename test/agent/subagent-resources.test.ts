import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { estimateMessagesTokens } from "../../src/agent/request-accounting.js";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import type { SubagentAssignment, SubagentRun, SubagentWorkerInput } from "../../src/agent/subagents/types.js";
import { HistoryTokenMeter } from "../../src/agent/subagents/worker-history.js";
import { FileSubagentStore, SUBAGENT_LIMITS } from "../../src/store/subagents.js";
import type { ChatMessage } from "../../src/types.js";
import { useSubagentProject } from "../helpers/subagent-project-hooks.js";

const assignment: SubagentAssignment = { title: "Inspect", prompt: "Read a module", cwd: useSubagentProject(), provider: "openai", model: "test" };

describe("subagent resource bounds", () => {
  it("counts private tool output but keeps it off fallback routes and out of retained history", () => {
    const placeholder: ChatMessage = { role: "tool", toolCallId: "c", content: "hidden" };
    const message = { ...placeholder, content: "fixture".repeat(200) };
    const route = { provider: "openai", model: "a" } as const;
    const history = [placeholder];
    const meter = new HistoryTokenMeter(history);
    meter.attachPrivateResult(placeholder, message, route);
    expect(meter.estimate()).toBe(estimateMessagesTokens([message]));
    expect(meter.forRoute(route)).toEqual([message]);
    expect(meter.forRoute({ ...route, model: "b" })).toEqual([placeholder]);
    expect(history[0]!.content).toBe("hidden");
  });

  it("only accounts for appended messages until a history rewrite", () => {
    const read = vi.fn(() => "shared prefix");
    const messages: ChatMessage[] = [{ role: "system", get content() { return read(); } }];
    const meter = new HistoryTokenMeter(messages);
    meter.estimate();
    const visits = read.mock.calls.length;
    expect(visits).toBeGreaterThan(0);
    for (let index = 0; index < 150; index++) {
      messages.push({ role: "tool", toolCallId: `call-${index}`, content: `Evidence ${index}` });
      meter.estimate();
    }
    expect(read).toHaveBeenCalledTimes(visits);
    expect(meter.estimate()).toBe(estimateMessagesTokens(messages));
    messages.splice(1, 150, { role: "user", content: "Compacted" });
    meter.invalidate();
    expect(meter.estimate()).toBe(estimateMessagesTokens(messages));
  });

  it("does not read a snapshot per streaming delta while joining a worker", async () => {
    let start!: (input: SubagentWorkerInput) => void;
    let finish!: (report: string) => void;
    const ready = new Promise<SubagentWorkerInput>(resolve => { start = resolve; });
    const manager = new SubagentManager("quiet-wait", { worker: input => new Promise<string>(resolve => { finish = resolve; start(input); }) });
    try {
      manager.setEnabled(true);
      const run = manager.start(assignment);
      const input = await ready;
      const joined = manager.wait(run.id);
      const snapshots = vi.spyOn(manager, "get");
      for (let i = 1; i <= 64; i++) input.emit({ kind: "assistant", text: "a".repeat(i), live: "delta" });
      expect(snapshots).not.toHaveBeenCalled();
      finish("Done");
      await expect(joined).resolves.toMatchObject({ status: "completed", report: "Done" });
    } finally {
      manager.dispose();
    }
  });

  it("archives only superseded attempts and never rewrites inactive history on disposal", async () => {
    const store = { load: () => [], save: vi.fn(), saveAttempt: vi.fn(), remove: vi.fn() };
    const manager = new SubagentManager("archive", { store, worker: async input => `Result ${input.run.attempt}` });
    try {
      manager.setEnabled(true);
      const { id } = manager.start(assignment);
      await manager.wait(id);
      manager.acknowledgeResult(id, 1);
      expect(store.saveAttempt).not.toHaveBeenCalled();
      manager.restart(id);
      await manager.wait(id);
      expect(store.saveAttempt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id, attempt: 1, report: "Result 1" }));
      store.save.mockClear();
      manager.dispose();
      expect(store.save).not.toHaveBeenCalled();
    } finally {
      manager.dispose();
    }
  });

  it("evicts idle private transcripts, not reports or live checkpoints", async () => {
    const manager = new SubagentManager("bounded-history", { worker: async input => {
      input.saveCheckpoint?.({ messages: [{ role: "user", content: "private context" }] });
      return "Retained result";
    } });
    try {
      manager.setEnabled(true);
      for (let index = 0; index < 8; index++) {
        const run = manager.start({ ...assignment, prompt: `Inspect module ${index}` });
        await manager.wait(run.id);
      }
      expect(manager.list().filter(run => run.recovery === "exact")).toHaveLength(6);
      expect(manager.pendingResults()).toHaveLength(8);
      const first = manager.list()[0]!;
      expect(first).toMatchObject({ recovery: "history", report: "Retained result" });
      expect(manager.restart(first.id)).toMatchObject({ recovery: "history" });
      await manager.wait(first.id);
      expect(manager.get(first.id, 1)?.report).toBe("Retained result");
    } finally {
      manager.dispose();
    }
  });

  it("bounds acknowledged attempt archives without dropping unacknowledged results or active logs", () => {
    const root = mkdtempSync(join(tmpdir(), "subagent-archive-bound-"));
    try {
      const store = new FileSubagentStore(root);
      const makeRun = (id: string, attempt: number, updatedAt: number, resultAcknowledged: boolean): SubagentRun => ({
        ...assignment, id, attempt, parentSessionId: "sess-bound", status: "completed", recovery: "history",
        createdAt: updatedAt, startedAt: updatedAt, updatedAt, events: [], report: `Report ${id}:${attempt}`,
        resultAcknowledged, deliveredReportChars: resultAcknowledged ? 12 : 0,
      });
      store.saveAttempt(makeRun("undelivered", 1, 1, false));
      const total = SUBAGENT_LIMITS.records * 2 + 4;
      for (let i = 1; i <= total; i++) {
        store.saveAttempt(makeRun("acked", i, i + 10, true));
      }
      const attempts = store.loadAttempts("sess-bound");
      expect(attempts.some(run => run.id === "undelivered" && run.attempt === 1)).toBe(true);
      expect(attempts.filter(run => run.resultAcknowledged)).toHaveLength(SUBAGENT_LIMITS.records * 2);
      expect(attempts.some(run => run.id === "acked" && run.attempt === 1)).toBe(false);
      expect(attempts.some(run => run.id === "acked" && run.attempt === total)).toBe(true);

      const oldest = makeRun("child-0", 1, 1, true);
      store.save(oldest);
      store.appendActivity(oldest, [{ sequence: 1, kind: "notice", text: "log", timestamp: 1 }]);
      const oldestLog = store.activityPath("sess-bound", oldest.id)!;
      expect(existsSync(oldestLog)).toBe(true);
      for (let i = 1; i <= SUBAGENT_LIMITS.records; i++) {
        store.save(makeRun(`child-${i}`, 1, i + 10, true));
      }
      expect(existsSync(oldestLog)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

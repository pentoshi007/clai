import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import { runSubagentTool } from "../../src/agent/subagents/tools.js";
import type { SubagentRun, SubagentWorkerInput } from "../../src/agent/subagents/types.js";
import { SubagentInbox } from "../../src/agent/turn/subagent-inbox.js";
import { FileSubagentStore, restoreSubagentRun } from "../../src/store/subagents.js";
import type { ChatMessage } from "../../src/types.js";
import { createSubagentPagerSource } from "../../src/ui-core/rendering/subagent-source.js";

const managers: SubagentManager[] = [];
const roots: string[] = [];
const report = "Status: complete\n## Findings\nOwnership is checked before allowing route access.\n## Evidence\nsrc/routes.ts:12 checks ownership of the requested resource.\n## Next steps\nNo code changes are required.\n## Coverage gaps\nRuntime behavior was not exercised.";
const assignment = { title: "Routes", prompt: "Inspect ownership", cwd: "/tmp", provider: "openai" as const, model: "test" };
const tick = async () => { for (let index = 0; index < 8; index++) await Promise.resolve(); };

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "clai-summary-"));
  roots.push(root);
  const store = new FileSubagentStore(root);
  const work: { input: SubagentWorkerInput; resolve: (report: string) => void }[] = [];
  const createManager = () => {
    const manager = new SubagentManager("parent", { store, worker: (input) => new Promise<string>((resolve) => {
      work.push({ input, resolve });
      input.signal.addEventListener("abort", () => resolve("This must not become a report"), { once: true });
    }) });
    managers.push(manager);
    manager.setEnabled(true);
    return manager;
  };
  return { store, work, createManager };
}

afterEach(async () => {
  for (const manager of managers.splice(0)) manager.dispose();
  await tick();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("durable subagent summary recovery", () => {
  it("restores unacknowledged earlier attempts separately from the latest child after process replacement", async () => {
    const { work, createManager } = fixture();
    const manager = createManager();
    const run = manager.start(assignment);
    await tick();
    work[0]!.resolve(report);
    await manager.wait(run.id);
    manager.restart(run.id);
    await tick();
    work[1]!.resolve(report.replace("Ownership is checked", "Route inputs are checked"));
    await manager.wait(run.id);
    manager.dispose();
    const restored = createManager();
    expect(restored.get(run.id)?.attempt).toBe(2);
    expect(restored.get(run.id, 1)?.report).toBe(report);
    expect(restored.pendingResults().map((run) => run.attempt).sort()).toEqual([1, 2]);
    restored.acknowledgeResult(run.id, 1);
    restored.dispose();
    const final = createManager();
    expect(final.pendingResults().map((run) => run.attempt)).toEqual([2]);
    expect(final.get(run.id, 1)?.resultAcknowledged).toBe(true);
  });

  it("updates one live reply in place, then commits or drops it", async () => {
    const { work, createManager } = fixture();
    const manager = createManager();
    const run = manager.start(assignment);
    await tick();
    const emit = work[0]!.input.emit;
    const texts = () => manager.get(run.id)!.events.map((event) => `${event.kind}:${event.text}`);
    emit({ kind: "tool", text: "Calling fs.read: {}" });
    emit({ kind: "assistant", text: "Draft", live: "delta" });
    emit({ kind: "assistant", text: "Draft reply", live: "delta" });
    emit({ kind: "notice", text: "retrying" });
    expect(texts()).toEqual(["tool:Calling fs.read: {}", "assistant:Draft reply", "notice:retrying"]);
    emit({ kind: "assistant", text: "", live: "drop" });
    expect(texts()).toEqual(["tool:Calling fs.read: {}", "notice:retrying"]);
    emit({ kind: "assistant", text: "Status: partial", live: "delta" });
    emit({ kind: "notice", text: "Status: partial checkpoint", live: "commit" });
    emit({ kind: "assistant", text: "Next", live: "delta" });
    expect(texts()).toEqual(["tool:Calling fs.read: {}", "notice:retrying", "notice:Status: partial checkpoint", "assistant:Next"]);
    expect(() => emit({ kind: "tool", text: "x", live: "delta" })).toThrow("Invalid subagent event");
    work[0]!.resolve(report);
    await manager.wait(run.id);
    expect(readFileSync(manager.activityPath(run.id)!, "utf8")).toContain("Next");
  });

  it("retains the full paged activity log beyond the in-memory event window", async () => {
    const { work, createManager } = fixture();
    const manager = createManager();
    const run = manager.start(assignment);
    await tick();
    work[0]!.input.emit({ kind: "assistant", text: "sk-first", live: "delta" });
    work[0]!.input.emit({ kind: "assistant", text: "sk-firstsecond", live: "delta" });
    work[0]!.input.emit({ kind: "assistant", text: "sk-firstsecond", live: "commit" });
    for (let index = 0; index < 150; index++) {
      work[0]!.input.emit({ kind: "tool", text: `Calling fs.read: ${JSON.stringify({ path: `evidence-${index}.ts` })}` });
      work[0]!.input.emit({ kind: "tool", text: `Success: Read evidence ${index}: ${"x".repeat(2000)}` });
    }
    work[0]!.resolve(report);
    await manager.wait(run.id);
    expect(manager.get(run.id)?.events.length).toBeLessThanOrEqual(96);
    const path = manager.activityPath(run.id)!;
    const content = readFileSync(path, "utf8");
    expect(content).toContain("Read evidence 0:");
    expect(content).toContain("Read evidence 149:");
    expect(content).not.toContain("sk-firstsecond");
    const source = createSubagentPagerSource(manager, run.id, 1024);
    const body = (await source.readPage(0)).body;
    expect(body).toContain("✓ Explored\n  └ Read evidence-0.ts");
    expect(body).not.toContain("Read evidence 0:");
    expect((await source.search("Read evidence-149.ts"))?.body).toContain("Read evidence-149.ts");
    expect(await source.search("Read evidence 149:")).toBeUndefined();
    source.dispose();
    manager.dispose();
    expect(createManager().activityPath(run.id)).toBe(path);
  });
  it("retains the last report through restart, activity eviction, stop, reload, and disabled delegation", async () => {
    const { work, createManager } = fixture();
    const manager = createManager();
    const run = manager.start(assignment);
    await tick();
    work[0]!.resolve(report);
    await manager.wait(run.id);
    manager.acknowledgeResult(run.id, 1);
    manager.restart(run.id);
    await tick();
    for (let index = 0; index < 120; index++) work[1]!.input.emit({ kind: "tool", text: `Activity ${index}` });
    work[1]!.input.saveCheckpoint!({ messages: [{ role: "user", content: "Compacted child context" }] });
    manager.stop(run.id);
    await manager.wait(run.id);
    manager.dispose();
    const restored = createManager();
    expect(restored.get(run.id)).toMatchObject({
      status: "stopped", attempt: 2, report: undefined,
      lastKnownSummary: { attempt: 1, status: "completed", report },
    });
    restored.setEnabled(false);
    const read = (offset: number, attempt = 1) => runSubagentTool({ name: "subagent.read", args: {
      id: run.id, view: "summary", attempt, offset, length: 50,
    } }, { manager: restored, ...assignment }, new AbortController().signal);
    const first = await read(0);
    const data = JSON.parse(first.output.slice(first.output.indexOf("\n") + 1));
    expect(first.ok).toBe(true);
    expect(data).toMatchObject({ status: "stopped", attempt: 2, summaryAttempt: 1, summaryStatus: "completed", report: report.slice(0, 50), nextOffset: 50 });
    expect((await read(50)).output).toContain(JSON.stringify(report.slice(50, 100)));
    expect((await read(0, 2)).ok).toBe(false);
    expect(restored.pendingResults()).toHaveLength(1);
  });

  it("retains a validated internal checkpoint summary without inventing a stopped report", async () => {
    const { work, createManager } = fixture();
    const manager = createManager();
    const run = manager.start(assignment);
    await tick();
    const partial = report.replace("Status: complete", "Status: partial").replace("Coverage gaps\nNone.", "Coverage gaps\nMore routes remain.");
    work[0]!.input.saveSummary!(partial);
    expect(() => work[0]!.input.saveSummary!("Unstructured interrupted output")).toThrow("invalid summary");
    manager.stop(run.id);
    await manager.wait(run.id);
    work[0]!.input.saveSummary!(report);
    manager.dispose();
    const restored = createManager();
    expect(restored.get(run.id)).toMatchObject({ status: "stopped", report: undefined,
      lastKnownSummary: { attempt: 1, status: "partial", report: partial } });
  });

  it("restores every unacknowledged result beyond the history cap and persists acknowledgements", () => {
    const { store, createManager } = fixture();
    for (let index = 0; index < 30; index++) store.save({ ...assignment,
      id: `child-${index}`, parentSessionId: "parent", attempt: 1, status: "completed",
      createdAt: index, updatedAt: index, report: `Report ${index}`, events: [], resultAcknowledged: false,
    });
    const manager = createManager();
    expect(manager.pendingResults()).toHaveLength(30);
    const messages: ChatMessage[] = [{ role: "system", content: "Stable parent prefix" }];
    const inbox = new SubagentInbox(manager, "parent", messages);
    const deliveries = inbox.prepare({ maxRequestTokens: 100_000, estimateTokens: (items) => items.reduce((sum, item) => sum + item.content.length, 0) });
    expect(new Set(deliveries.map(({ id }) => id)).size).toBe(30);
    expect(messages[0]).toEqual({ role: "system", content: "Stable parent prefix" });
    inbox.acknowledge(deliveries);
    manager.dispose();
    expect(createManager().pendingResults()).toEqual([]);
    expect(store.load("parent")).toHaveLength(24);
  });

  it("upgrades legacy reports and rejects invalid summary metadata", () => {
    const run: SubagentRun = { ...assignment, id: "legacy", parentSessionId: "parent", attempt: 1,
      status: "completed", createdAt: 1, updatedAt: 1, events: [], report };
    expect(restoreSubagentRun(run, "parent")?.lastKnownSummary).toEqual({ attempt: 1, status: "completed", report });
    for (const summary of [null, { attempt: 2, status: "completed", report }, { attempt: 1, status: "stopped", report }, { attempt: 1, status: "partial", report: "" }]) {
      expect(restoreSubagentRun({ ...run, lastKnownSummary: summary }, "parent")).toBeUndefined();
    }
  });

  it("redacts stored summaries separately from report and activity fields", () => {
    const { store } = fixture();
    store.save({ ...assignment, id: "redacted", parentSessionId: "parent", attempt: 2,
      status: "stopped", createdAt: 1, updatedAt: 2, events: [],
      lastKnownSummary: { attempt: 1, status: "completed", report: `${report}\npassword=private` } });
    const restored = store.load("parent")[0]!;
    expect(restored.lastKnownSummary?.report).toContain("password=[redacted]");
    expect(restored.lastKnownSummary?.report).not.toContain("private");
  });
});

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OrchestrationStore } from "../../src/agent/subagents/orchestration-store.js";
import * as merger from "../../src/agent/subagents/shard-merger.js";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import type { TargetScopeClaim } from "../../src/agent/subagents/hacker-types.js";
import type { SubagentWorkerInput } from "../../src/agent/subagents/types.js";

const REPORT = [
  "Status: complete", "## Summary", "Finished testing.", "## Findings", "No findings",
  "## Coverage", "All assigned surfaces tested", "## Files", "shard notes", "## Debrief",
  "FALSIFIED_CLAIMS:", "OBSERVED_DELTAS:", "ADJACENT_PIVOTS:", "SPINOFF_SURFACES:", "CREATED_FILES:",
].join("\n");

const scope: TargetScopeClaim = {
  surfaceIds: ["S-001"], hosts: ["api.example.test"], routePrefixes: ["/v1"], vulnFamilies: ["idor"],
  accountIds: [], leaseMode: "read_only", requiresBrowser: false, requiresOtpMail: false,
};

const managers: SubagentManager[] = [];
const dirs: string[] = [];
const tick = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

function setup() {
  const targetDir = mkdtempSync(join(tmpdir(), "clai-queue-"));
  dirs.push(targetDir);
  const work: { input: SubagentWorkerInput; resolve: (report: string) => void }[] = [];
  const manager = new SubagentManager(`queue-parent-${dirs.length}`, {
    worker: (input) => new Promise<string>((resolve) => { work.push({ input, resolve }); }),
  });
  managers.push(manager);
  manager.setEnabled(true);
  manager.reconcileHackerCapacity(true);
  const assignment = { title: "Tester", prompt: "Test the scope", cwd: targetDir, provider: "openai" as const, model: "test" };
  return { manager, work, targetDir, assignment };
}

afterEach(async () => {
  for (const manager of managers.splice(0)) manager.dispose();
  await tick();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("queued subagent follow-ups", () => {
  it("keeps an unread hacker report pending when a late message queues the next attempt", async () => {
    const { manager, work, targetDir, assignment } = setup();
    const { id } = manager.start({ ...assignment, role: "hacker_tester", targetDir, targetScope: scope });
    await tick();
    manager.send(id, { text: "Also check pagination" });
    work[0]!.resolve(REPORT);
    await tick();
    expect(work).toHaveLength(2);
    expect(manager.get(id, 1)).toMatchObject({ report: REPORT, resultAcknowledged: false });
    expect(manager.pendingResults().map((run) => `${run.id}:${run.attempt}`)).toContain(`${id}:1`);
  });

  it("drops the queued markers from an unread result once its next attempt starts", async () => {
    const { manager, work, assignment } = setup();
    const first = manager.start({ ...assignment, prompt: "First part" });
    manager.start({ ...assignment, prompt: "Second part" });
    await tick();
    manager.setCapacity(1);
    work[0]!.resolve("First report");
    await manager.wait(first.id);
    manager.send(first.id, { text: "One more thing" });
    work[1]!.resolve("Second report");
    await tick();
    expect(work).toHaveLength(3);
    const unread = manager.pendingResults().find((run) => run.id === first.id);
    expect(unread).toMatchObject({ attempt: 1, report: "First report" });
    expect(unread?.queuedAt).toBeUndefined();
    expect(unread?.inbox).toBeUndefined();
  });

  it("keeps an untargeted wait blocked while the only unread result has a queued follow-up", async () => {
    const { manager, work, assignment } = setup();
    const first = manager.start({ ...assignment, prompt: "First part" });
    manager.start({ ...assignment, prompt: "Second part" });
    await tick();
    manager.setCapacity(1);
    work[0]!.resolve("First report");
    await manager.wait(first.id);
    manager.send(first.id, { text: "One more thing" });
    let woke = false;
    const waiting = manager.waitAny().then((run) => { woke = true; return run; });
    await tick();
    expect(woke).toBe(false);
    work[1]!.resolve("Second report");
    await tick();
    expect((await waiting)?.queuedAt).toBeUndefined();
  });
});

async function reviewing() {
  const fixture = setup();
  const { manager, work, targetDir, assignment } = fixture;
  const { id } = manager.start({ ...assignment, role: "hacker_tester", targetDir, targetScope: scope });
  await tick();
  work[0]!.resolve(REPORT);
  await manager.wait(id);
  manager.beginReview(id, 1);
  return { ...fixture, id };
}

describe("review and delivery boundaries", () => {
  it("wakes an existing general wait when the only queued follow-up is withdrawn", async () => {
    const { manager, work, assignment } = setup();
    const { id } = manager.start(assignment);
    manager.start({ ...assignment, prompt: "Other work" });
    await tick();
    manager.setCapacity(1);
    work[0]!.resolve("Ready");
    await manager.wait(id);
    const queued = manager.send(id, { text: "Another question" });
    const waiting = manager.waitAny(undefined, 200);
    manager.withdraw(id, queued.inbox![0]!.id);
    expect(await waiting).toMatchObject({ id, attempt: 1, report: "Ready" });
  });

  it("keeps a failed merge in review, so a retry can actually finish it", async () => {
    const { manager, id } = await reviewing();
    const merge = vi.spyOn(merger, "mergeShard").mockImplementationOnce(() => { throw new Error("fixture write error"); });
    try {
      expect(() => manager.completeReview(id, 1, "accepted")).toThrow(/fixture write error/);
      expect(manager.activeReview()?.id).toBe(id);
      expect(manager.orchestrationState()?.activeReviewKey).toBe(`${id}:1`);
      manager.completeReview(id, 1, "accepted");
      expect(manager.pendingResults()).toHaveLength(0);
      expect(merge).toHaveBeenCalledTimes(2);
    } finally {
      merge.mockRestore();
    }
  });

  it("honors duplicate review receipts but does not claim to have applied a different verdict", async () => {
    const { manager, id } = await reviewing();
    const first = manager.completeReview(id, 1, "escalate");
    expect(manager.completeReview(id, 1, "escalate")).toEqual(first);
    expect(() => manager.completeReview(id, 1, "accepted")).toThrow(/already|closed/i);
    expect(manager.orchestrationState()).toEqual(first);
  });

  it("does not resurrect a closed review through a late partial delivery receipt", async () => {
    const { manager, id } = await reviewing();
    manager.completeReview(id, 1, "accepted");
    manager.advanceDeliveredReport(id, 1, 0, 10);
    manager.acknowledgeResult(id, 1, 0, 10);
    expect(manager.pendingResults()).toHaveLength(0);
    expect(manager.get(id)?.resultAcknowledged).toBe(true);
  });

  it("never merges a running attempt as a finished report", async () => {
    const { manager, targetDir, assignment } = setup();
    const { id } = manager.start({ ...assignment, role: "hacker_tester", targetDir, targetScope: scope });
    expect(() => manager.completeReview(id, 1, "accepted")).toThrow(/settle|running/i);
    expect(manager.get(id)?.status).toBe("running");
    expect(manager.settledResults()).toHaveLength(0);
  });
});

describe("orchestration state cleanup", () => {
  it("does not overwrite another session's active state on turn end", async () => {
    const { manager, targetDir } = await reviewing();
    const store = new OrchestrationStore(targetDir);
    const other = { ...manager.orchestrationState()!, sessionId: "another-parent" };
    store.saveState(other);
    manager.recordTurnEnd("exhaustive_no_findings");
    expect(manager.orchestrationState()).toBeUndefined();
    expect(store.loadState()).toEqual(other);
  });

  it("drops stale orchestration and review data when purging history", async () => {
    const { manager } = await reviewing();
    manager.purge();
    expect(manager.list()).toEqual([]);
    expect(manager.orchestrationSummary()).toBeUndefined();
    expect(manager.orchestrationState()).toBeUndefined();
  });
});

describe("orchestration session ownership", () => {
  it("does not take ownership back when a previous session restarts a child", async () => {
    const { manager, targetDir, assignment, work } = setup();
    const { id } = manager.start({ ...assignment, role: "hacker_reviewer", targetDir });
    await tick();
    work[0]!.resolve(REPORT);
    await manager.wait(id);
    const store = new OrchestrationStore(targetDir);
    const owner = { ...store.loadState()!, sessionId: "another-parent", activeReviewKey: "current:1" };
    store.saveState(owner);
    const leases = readFileSync(store.leasesPath, "utf8");
    expect(manager.restart(id, undefined, { fresh: true }).attempt).toBe(2);
    await tick();
    expect(store.loadState()).toEqual(owner);
    expect(readFileSync(store.leasesPath, "utf8")).toBe(leases);
    work[1]!.resolve(REPORT);
    await manager.wait(id);
    expect(store.loadState()).toEqual(owner);
  });

  it("does not adopt replaced folder state during a late settlement", async () => {
    const { manager, targetDir, assignment, work } = setup();
    const { id } = manager.start({ ...assignment, role: "hacker_reviewer", targetDir });
    await tick();
    const store = new OrchestrationStore(targetDir);
    const moved = { ...store.loadState()!, sessionId: "another-parent", targetDir: join(targetDir, "original") };
    store.saveState(moved);
    work[0]!.resolve(REPORT);
    await manager.wait(id);
    expect(store.loadState()).toEqual(moved);
  });

  it("preserves the new owner's state and leases on old-session restore and late settlement", async () => {
    const { manager, assignment, targetDir, work } = setup();
    const role = { ...assignment, role: "hacker_tester" as const, targetDir, targetScope: scope };
    const { id } = manager.start(role);
    await tick();
    const store = new OrchestrationStore(targetDir);
    const other = { ...manager.orchestrationState()!, sessionId: "another-parent" };
    store.saveState(other);
    const leases = readFileSync(store.leasesPath, "utf8");
    const restored = new SubagentManager(manager.parentSessionId, {
      store: { load: () => manager.list(), save: vi.fn(), remove: vi.fn() },
    });
    managers.push(restored);
    expect(restored.list()).toHaveLength(1);
    expect(readFileSync(store.leasesPath, "utf8")).toBe(leases);
    work[0]!.resolve(REPORT);
    await manager.wait(id);
    expect(store.loadState()).toEqual(other);
    expect(readFileSync(store.leasesPath, "utf8")).toBe(leases);
    expect(() => manager.completeReview(id, 1, "accepted")).toThrow(/different orchestration session/);
  });

  it("ignores stale cache callbacks after a purge", async () => {
    const { manager, targetDir, assignment, work } = await reviewing();
    manager.purge();
    work[0]!.input.recordPromptCache?.({ role: "previous", promptTokens: 99, cacheReadTokens: 55 });
    manager.start({ ...assignment, role: "hacker_tester", targetDir, targetScope: scope });
    await tick();
    work[1]!.input.recordPromptCache?.({ role: "current", promptTokens: 25, cacheReadTokens: 12 });
    manager.recordTurnEnd("exhaustive_no_findings");
    const summary = JSON.parse(readFileSync(new OrchestrationStore(targetDir).summaryPath, "utf8"));
    expect(Object.keys(summary.cacheByRole)).toEqual(["current"]);
  });
});

describe("role attempts after review", () => {
  it("preserves the accepted verdict when a later user message begins a new attempt", async () => {
    const { manager, id } = await reviewing();
    manager.completeReview(id, 1, "accepted");
    manager.send(id, { text: "One more detail" });
    manager.markReviewFollowup(id, 1);
    expect(manager.get(id, 1)?.reviewState).toBe("accepted");
    expect(manager.get(id)?.attempt).toBe(2);
  });

  it("stops live writers on revocation without blocking read-only work", async () => {
    const { manager, assignment, targetDir, work } = setup();
    const role = { ...assignment, role: "hacker_tester" as const, targetDir, targetScope: scope };
    const { id } = manager.start(role);
    await tick();
    manager.setImplementationAllowed(false);
    expect(work[0]!.input.signal.aborted).toBe(true);
    expect(() => manager.send(id, { text: "New instruction" })).toThrow(/agent mode/i);
    work[0]!.resolve(REPORT);
    await manager.wait(id);
    expect(() => manager.start(role)).toThrow(/agent mode/i);
    expect(manager.start(assignment).status).toBe("running");
  });

  it("does not restart a write-capable role after switching to read-only mode", async () => {
    const { manager, id } = await reviewing();
    manager.setImplementationAllowed(false);
    expect(() => manager.restart(id)).toThrow(/agent mode/i);
    expect(() => manager.send(id, { text: "Follow-up" })).toThrow(/agent mode/i);
    expect(manager.activeReview()?.id).toBe(id);
    manager.setImplementationAllowed(true);
    expect(manager.send(id, { text: "Follow-up" }).attempt).toBe(2);
  });
});

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import { SubagentInbox } from "../../src/agent/turn/subagent-inbox.js";
import { runSubagent } from "../../src/agent/subagents/worker.js";
import { FileSubagentStore } from "../../src/store/subagents.js";
import { OrchestrationStore } from "../../src/agent/subagents/orchestration-store.js";
import { evaluateOrchestratorGate } from "../../src/agent/subagents/hacker-orchestrator-gate.js";
import { HACKER_ORCHESTRATION_DEFAULTS, type TargetScopeClaim } from "../../src/agent/subagents/hacker-types.js";
import type { SubagentAssignment, SubagentWorkerInput } from "../../src/agent/subagents/types.js";
import type { ChatMessage } from "../../src/types.js";

const dirs: string[] = [];
const managers: SubagentManager[] = [];
const tick = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

afterEach(async () => {
  for (const manager of managers.splice(0)) manager.dispose();
  await tick();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const REPORT = [
  "Status: complete", "## Summary", "Tested.", "## Findings", "No findings", "## Coverage", "All tested",
  "## Files", "runs/x/notes.md", "## Debrief", "FALSIFIED_CLAIMS: []", "OBSERVED_DELTAS: []", "ADJACENT_PIVOTS: []",
  "SPINOFF_SURFACES: []", "CREATED_FILES: []",
].join("\n");

const scope = (id: string, host: string, overrides: Partial<TargetScopeClaim> = {}): TargetScopeClaim => ({
  surfaceIds: [id], hosts: [host], routePrefixes: [`/${id}`], vulnFamilies: ["idor"],
  accountIds: [], leaseMode: "read_only", requiresBrowser: false, requiresOtpMail: false, ...overrides,
});

let counter = 0;

function controlled() {
  const work: { input: SubagentWorkerInput; resolve: (report: string) => void }[] = [];
  const manager = new SubagentManager(`edge-parent-${++counter}`, {
    worker: (input) => new Promise<string>((resolve) => { work.push({ input, resolve }); }),
  });
  managers.push(manager);
  manager.setEnabled(true);
  manager.reconcileHackerCapacity(true);
  return { manager, work };
}

function assignment(targetDir: string, id: string, host: string, overrides: Partial<SubagentAssignment> = {}): SubagentAssignment {
  return {
    title: `Child ${id}`, prompt: `Test ${id}`, cwd: targetDir, provider: "openai", model: "test",
    role: "hacker_tester", targetDir, targetScope: scope(id, host), ...overrides,
  };
}

async function settled(manager: SubagentManager, id: string) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const run = manager.get(id);
    if (run && run.status !== "running" && run.status !== "stopping") return run;
    await tick();
  }
  throw new Error("child did not settle");
}

describe("hacker orchestration edge cases", () => {
  it("allows ending for Q&A and targeted checks and enforces convergence caps", () => {
    const base = {
      phase: "testing" as const, queuedReviews: 0, liveChildren: 0, freeSlots: 3, pendingPartitions: 0,
      unvalidatedFindings: 0, staleReports: 0, informationalQuery: false, userAborted: false, nudgesUsed: 0,
    };
    expect(evaluateOrchestratorGate({ ...base, informationalQuery: true, pendingPartitions: 5 }).allowEnd).toBe(true);
    expect(evaluateOrchestratorGate({ ...base, phase: "followup_qa", pendingPartitions: 5 }).allowEnd).toBe(true);
    expect(HACKER_ORCHESTRATION_DEFAULTS.maxReconRevisions).toBe(3);
    expect(HACKER_ORCHESTRATION_DEFAULTS.maxReviewerRounds).toBe(3);
    expect(HACKER_ORCHESTRATION_DEFAULTS.maxCoverageEpochs).toBe(3);
    expect(HACKER_ORCHESTRATION_DEFAULTS.maxReporterLintRetries).toBe(1);
  });

  it("retains 55 settled hacker records on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "clai-edge-store-"));
    dirs.push(dir);
    const store = new FileSubagentStore(dir);
    for (let index = 0; index < 55; index += 1) {
      store.save({
        id: `child-${index}`, parentSessionId: "parent", title: `Child ${index}`, prompt: "Work", cwd: "/tmp",
        provider: "openai", model: "test", attempt: 1, status: "completed", report: "Status: complete", recovery: "history",
        createdAt: index, updatedAt: index, events: [], role: "hacker_tester", resultAcknowledged: true,
      });
    }
    expect(store.load("parent")).toHaveLength(55);
  });

  it("rejects overlapping target scopes and disruptive_tail conflicts safely", async () => {
    const targetDir = mkdtempSync(join(tmpdir(), "clai-edge-lease-"));
    dirs.push(targetDir);
    const { manager } = controlled();
    manager.start(assignment(targetDir, "S-001", "api.example.test"));
    expect(() => manager.start(assignment(targetDir, "S-001", "other.example.test"))).toThrow(/surface:S-001/);
    expect(() => manager.start(assignment(targetDir, "S-002", "api.example.test", { targetScope: scope("S-002", "api.example.test", { routePrefixes: ["/S-001/admin"] }) }))).toThrow(/host:api.example.test/);
    manager.start(assignment(targetDir, "S-003", "admin.example.test", { targetScope: scope("S-003", "admin.example.test", { leaseMode: "mutating", accountIds: ["acct-a"] }) }));
    expect(() => manager.start(assignment(targetDir, "S-004", "logout.example.test", { targetScope: scope("S-004", "logout.example.test", { leaseMode: "disruptive", accountIds: ["acct-a"] }) }))).toThrow(/account:acct-a/);
    const queuedDir = mkdtempSync(join(tmpdir(), "clai-edge-barrier-"));
    dirs.push(queuedDir);
    const store = new OrchestrationStore(queuedDir);
    store.saveState({
      schemaVersion: 1, sessionId: "s", targetDir: queuedDir, engagementType: "pentest", phase: "testing", reconRevisions: 0,
      reviewerRounds: 0, coverageEpoch: 1, maxConcurrent: 3, partitions: [{
        id: "p1", title: "Standard", category: "web", priority: 1, targetScope: scope("S-010", "std.example.test", { accountIds: ["acct-b"] }),
        requiredReferences: [], brief: "", status: "queued", dependsOn: [], phaseLane: "standard",
      }], reviewQueue: [], findings: [], capabilities: [], deadEnds: [], frontier: [], reviewerHistory: [], updatedAt: 1,
    } as never);
    expect(() => manager.start(assignment(queuedDir, "S-012", "logout.example.test", { targetScope: scope("S-012", "logout.example.test", { leaseMode: "disruptive", accountIds: ["acct-b"] }) }))).toThrow(/disruptive_tail blocked by pending partition p1/);
  });

  it("returns the live hacker child for an identical start and still refuses a different overlapping one", async () => {
    const targetDir = mkdtempSync(join(tmpdir(), "clai-edge-duplicate-"));
    dirs.push(targetDir);
    const { manager, work } = controlled();
    const first = manager.start(assignment(targetDir, "S-001", "api.example.test"));
    expect(manager.start(assignment(targetDir, "S-001", "api.example.test")).id).toBe(first.id);
    expect(() => manager.start(assignment(targetDir, "S-001", "other.example.test"))).toThrow(/surface:S-001/);
    await tick();
    expect(work).toHaveLength(1);
  });

  it("re-acquires the lease on follow-up and preserves reports when orchestration is disabled", async () => {
    const targetDir = mkdtempSync(join(tmpdir(), "clai-edge-followup-"));
    dirs.push(targetDir);
    const { manager, work } = controlled();
    const run = manager.start(assignment(targetDir, "S-001", "api.example.test"));
    await tick();
    work[0]!.resolve(REPORT);
    await settled(manager, run.id);
    const leasesPath = join(targetDir, ".clai-orchestration", "leases.json");
    expect(JSON.parse(readFileSync(leasesPath, "utf8"))).toEqual([]);
    manager.send(run.id, { text: "Check the admin route too" });
    await tick();
    expect(JSON.parse(readFileSync(leasesPath, "utf8"))).toHaveLength(1);
    manager.setEnabled(false);
    await tick();
    await tick();
    expect(manager.get(run.id, 1)?.report).toBe(REPORT);
    expect(manager.pendingResults().some((entry) => entry.id === run.id && entry.attempt === 1)).toBe(true);
  });

  it("re-delivers the same active review after compaction instead of skipping to the next queued report", async () => {
    const targetDir = mkdtempSync(join(tmpdir(), "clai-edge-compact-"));
    dirs.push(targetDir);
    const { manager, work } = controlled();
    const first = manager.start(assignment(targetDir, "S-001", "a.example.test", { reviewPriority: 0 }));
    const second = manager.start(assignment(targetDir, "S-002", "b.example.test", { reviewPriority: 1 }));
    await tick();
    work[0]!.resolve(REPORT);
    work[1]!.resolve(REPORT);
    await settled(manager, first.id);
    await settled(manager, second.id);
    const messages: ChatMessage[] = [];
    const inbox = new SubagentInbox(manager, manager.parentSessionId, messages, { hackerMode: true });
    const estimate = { maxRequestTokens: 1_000_000, estimateTokens: () => 0 };
    const firstDelivery = inbox.prepare(estimate);
    expect(firstDelivery[0]!.id).toBe(first.id);
    const again = inbox.prepare(estimate);
    expect(again[0]!.id).toBe(first.id);
    expect(again[0]!.message).toBe(firstDelivery[0]!.message);
    expect(messages.filter((message) => message.subagentReceipt?.id === second.id)).toHaveLength(0);
  });

  it("fails safely when a hacker child targetDir does not exist", async () => {
    const input: SubagentWorkerInput = {
      run: {
        id: "child-missing", parentSessionId: "parent", title: "Missing", prompt: "Test", cwd: "/tmp", provider: "openai",
        model: "test", attempt: 1, status: "running", createdAt: 1, updatedAt: 1, events: [], role: "hacker_tester",
        targetDir: "/nonexistent/clai-target-dir", targetScope: scope("S-001", "api.example.test"),
      },
      signal: new AbortController().signal, emit: () => undefined,
    };
    await expect(runSubagent(input)).rejects.toThrow(/targetDir is not a directory/);
  });
});

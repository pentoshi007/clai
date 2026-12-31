import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import { FileSubagentStore, SUBAGENT_LIMITS } from "../../src/store/subagents.js";
import type { SubagentAssignment, SubagentCheckpoint, SubagentRun, SubagentWorkerInput } from "../../src/agent/subagents/types.js";
import type { TargetScopeClaim } from "../../src/agent/subagents/hacker-types.js";

const dirs: string[] = [];
const managers: SubagentManager[] = [];
const tick = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "clai-hacker-persist-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const manager of managers.splice(0)) manager.dispose();
  await tick();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const scope: TargetScopeClaim = {
  surfaceIds: ["S-001"], hosts: ["api.example.test"], routePrefixes: ["/v1/users"], vulnFamilies: ["idor"],
  accountIds: ["acct-a"], leaseMode: "read_only", requiresBrowser: false, requiresOtpMail: false,
};

const TESTER_REPORT = [
  "Status: complete", "## Summary", "Tested the assigned surface.", "## Findings", "No findings",
  "## Coverage", "Tested /v1/users; untested dimensions: none", "## Files", "runs/child/notes.md",
  "## Debrief", "FALSIFIED_CLAIMS: []", "OBSERVED_DELTAS: []", "ADJACENT_PIVOTS: []", "SPINOFF_SURFACES: []", "CREATED_FILES: []",
].join("\n");

function assignment(targetDir: string, overrides: Partial<SubagentAssignment> = {}): SubagentAssignment {
  return {
    title: "Test surface", prompt: "Test /v1/users", cwd: targetDir, provider: "openai", model: "test",
    role: "hacker_tester", targetDir, targetScope: scope, ...overrides,
  };
}

function controlled(store?: FileSubagentStore, parentSessionId = "parent") {
  const work: { input: SubagentWorkerInput; resolve: (report: string) => void; reject: (error: Error) => void }[] = [];
  const manager = new SubagentManager(parentSessionId, {
    ...(store ? { store } : {}),
    identity: () => "hacker",
    worker: (input) => new Promise<string>((resolve, reject) => { work.push({ input, resolve, reject }); }),
  });
  managers.push(manager);
  manager.setEnabled(true);
  return { manager, work };
}

describe("zero-loss hacker persistence", () => {
  it("retains more than 24 settled hacker records while developer records still cap", () => {
    const store = new FileSubagentStore(tempDir());
    for (let index = 0; index < 40; index += 1) {
      store.save({
        id: `hacker-${index}`, parentSessionId: "parent", title: `Child ${index}`, prompt: "Work", cwd: "/tmp",
        provider: "openai", model: "test", attempt: 1, status: "completed", report: "Status: complete", recovery: "history",
        createdAt: index, updatedAt: index, events: [], role: "hacker_tester", resultAcknowledged: true,
      });
    }
    expect(store.load("parent")).toHaveLength(40);
    for (let index = 0; index < SUBAGENT_LIMITS.records + 10; index += 1) {
      store.save({
        id: `dev-${index}`, parentSessionId: "dev-parent", title: `Dev ${index}`, prompt: "Work", cwd: "/tmp",
        provider: "openai", model: "test", attempt: 1, status: "completed", report: "Status: complete", recovery: "history",
        createdAt: index, updatedAt: index, events: [], resultAcknowledged: true,
      });
    }
    expect(store.load("dev-parent").length).toBeLessThanOrEqual(SUBAGENT_LIMITS.records);
  });

  it("round-trips a 400-call recon record with hacker metadata", () => {
    const store = new FileSubagentStore(tempDir());
    const recon: SubagentRun = {
      id: "recon-1", parentSessionId: "parent", title: "Recon", prompt: "Map the estate", cwd: "/tmp/target",
      provider: "openai", model: "test", attempt: 1, status: "completed", report: "Status: complete", recovery: "history",
      createdAt: 1, updatedAt: 1, events: [], role: "hacker_recon", targetDir: "/tmp/target", targetScope: scope,
      requiredReferences: ["operations.md"], parentFindingIds: ["F-01"], cleanRoom: false, reviewState: "queued",
      reviewPriority: 1, lintRetries: 0, maxToolCalls: 400, resultAcknowledged: true,
    };
    store.save(recon);
    expect(store.load("parent")[0]).toMatchObject({
      role: "hacker_recon", targetDir: "/tmp/target", targetScope: scope, requiredReferences: ["operations.md"],
      parentFindingIds: ["F-01"], reviewState: "queued", reviewPriority: 1, lintRetries: 0, maxToolCalls: 400,
    });
  });

  it("preserves an existing report when an interrupted run is restored", () => {
    const store = new FileSubagentStore(tempDir());
    store.save({
      id: "interrupted", parentSessionId: "parent", title: "Child", prompt: "Work", cwd: "/tmp", provider: "openai",
      model: "test", attempt: 1, status: "running", report: "Status: partial\n## Summary\nSaved", recovery: "exact",
      createdAt: 1, updatedAt: 1, events: [], role: "hacker_tester", resultAcknowledged: false,
    });
    const restored = store.load("parent")[0]!;
    expect(restored.status).toBe("stopped");
    expect(restored.report).toContain("Saved");
    expect(restored.resultAcknowledged).toBe(false);
  });

  it("keeps the report when a running child is stopped", async () => {
    const { manager, work } = controlled();
    const run = manager.start(assignment(tempDir()));
    await tick();
    work[0]!.resolve(TESTER_REPORT);
    manager.stop(run.id);
    const settled = await manager.wait(run.id);
    expect(settled.status).toBe("stopped");
    expect(settled.report).toBe(TESTER_REPORT);
    expect(settled.lastKnownSummary?.report).toBe(TESTER_REPORT);
  });

  it("keeps an unreviewed report when a paused child is stopped", async () => {
    const { manager, work } = controlled();
    const run = manager.start(assignment(tempDir()));
    await tick();
    work[0]!.input.saveSummary?.(TESTER_REPORT);
    work[0]!.resolve({ status: "paused", reason: "tool_calls", elapsedMs: 10, toolCalls: 3, recentCalls: [] });
    const paused = await manager.wait(run.id);
    expect(paused.status).toBe("paused");
    manager.stop(run.id);
    const stopped = manager.get(run.id)!;
    expect(stopped.status).toBe("stopped");
    expect(stopped.lastKnownSummary?.report).toBe(TESTER_REPORT);
    expect(stopped.resultAcknowledged).toBe(false);
  });

  it("persists checkpoints to the target shard and reloads them after restart", async () => {
    const history = tempDir();
    const targetDir = tempDir();
    const store = new FileSubagentStore(history);
    const { manager, work } = controlled(store, "parent-checkpoint");
    const run = manager.start(assignment(targetDir));
    await tick();
    const checkpoint: SubagentCheckpoint = {
      messages: [{ role: "system", content: "core" }, { role: "user", content: "task" }],
      identity: "hacker", nativeTools: true, route: { provider: "openai", model: "test" },
    };
    work[0]!.input.saveCheckpoint?.(checkpoint);
    work[0]!.resolve(TESTER_REPORT);
    await manager.wait(run.id);
    const checkpointPath = join(targetDir, ".clai-orchestration", "runs", run.id, "checkpoint-a1.json");
    expect(existsSync(checkpointPath)).toBe(true);
    expect(existsSync(join(targetDir, ".clai-orchestration", "runs", run.id, "report-a1.md"))).toBe(true);
    manager.dispose();
    const restored = controlled(store, "parent-checkpoint");
    const restarted = restored.manager.restart(run.id);
    expect(restarted.recovery).toBe("exact");
    await tick();
    expect(restored.work[0]!.input.checkpoint?.messages).toEqual(checkpoint.messages);
  });

  it("releases leases on settlement and dispose", async () => {
    const targetDir = tempDir();
    const { manager, work } = controlled();
    const run = manager.start(assignment(targetDir));
    await tick();
    const leasesPath = join(targetDir, ".clai-orchestration", "leases.json");
    expect(JSON.parse(readFileSync(leasesPath, "utf8"))).toHaveLength(1);
    work[0]!.resolve(TESTER_REPORT);
    await manager.wait(run.id);
    expect(JSON.parse(readFileSync(leasesPath, "utf8"))).toEqual([]);
    const second = manager.start(assignment(targetDir, { title: "Second", targetScope: { ...scope, surfaceIds: ["S-002"] } }));
    await tick();
    expect(JSON.parse(readFileSync(leasesPath, "utf8"))).toHaveLength(1);
    manager.dispose();
    expect(JSON.parse(readFileSync(leasesPath, "utf8"))).toEqual([]);
    expect(second.id).toBeTruthy();
  });
});

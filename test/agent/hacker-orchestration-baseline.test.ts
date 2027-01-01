import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionController } from "../../src/app/controllers/session-controller.js";
import { createTurnOutcome } from "../../src/agent/turn-outcome.js";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import { hackerRoleReasoning, subagentReasoning } from "../../src/agent/subagents/reasoning.js";
import { settlementThreshold, workerLimits, WorkerSlice } from "../../src/agent/subagents/worker-budget.js";
import { HACKER_CALL_LIMITS, HACKER_ROLES, isHackerOrchestrationActive, isHackerRole, type TargetScopeClaim } from "../../src/agent/subagents/hacker-types.js";
import { isHackerOrchestrationFeatureEnabled } from "../../src/store/config/endpoints.js";
import { createSubagentStore } from "../../src/store/subagents.js";
import { highestReasoningPreference } from "../../src/llm/lowest-reasoning.js";
import { DEFAULT_SUBAGENT_CAPACITY, MAX_SUBAGENT_CAPACITY, SUBAGENT_CALL_LIMITS, type SubagentAssignment, type SubagentWorkerInput } from "../../src/agent/subagents/types.js";

const managers: SubagentManager[] = [];
const sessions: SessionController[] = [];
const tempDirs: string[] = [];
const tick = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

afterEach(async () => {
  for (const manager of managers.splice(0)) manager.dispose();
  for (const session of sessions.splice(0)) session.dispose();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  await tick();
});

const scope: TargetScopeClaim = {
  surfaceIds: ["S-001"], hosts: ["api.example.test"], routePrefixes: ["/v1/users"], vulnFamilies: ["idor"],
  accountIds: ["acct-a"], leaseMode: "read_only", requiresBrowser: false, requiresOtpMail: false,
};

const recon: SubagentAssignment = {
  title: "Recon", prompt: "Map the estate", cwd: "/tmp", provider: "openai", model: "test",
  role: "hacker_recon", targetDir: "/tmp/target", targetScope: scope, requiredReferences: ["operations.md"],
  parentFindingIds: ["F-01"], cleanRoom: false, reviewState: "queued", reviewPriority: 1, lintRetries: 0,
};

let parentCounter = 0;

function controlled() {
  const work: { input: SubagentWorkerInput; resolve: (report: string) => void }[] = [];
  const manager = new SubagentManager(`parent-${++parentCounter}`, {
    worker: (input) => new Promise<string>((resolve) => { work.push({ input, resolve }); }),
  });
  managers.push(manager);
  manager.setEnabled(true);
  return { manager, work };
}

describe("hacker orchestration feature flag", () => {
  it("defaults to enabled and honors an explicit false", () => {
    expect(isHackerOrchestrationFeatureEnabled({})).toBe(true);
    expect(isHackerOrchestrationFeatureEnabled({ hackerOrchestration: undefined })).toBe(true);
    expect(isHackerOrchestrationFeatureEnabled({ hackerOrchestration: true })).toBe(true);
    expect(isHackerOrchestrationFeatureEnabled({ hackerOrchestration: false })).toBe(false);
  });

  it("activates only for hacker agent mode with orchestration on and the feature enabled", () => {
    const base = { identity: "hacker" as const, mode: "agent" as const, isPlanMode: false, orchestrationEnabled: true, featureEnabled: true };
    expect(isHackerOrchestrationActive(base)).toBe(true);
    expect(isHackerOrchestrationActive({ ...base, identity: "developer" })).toBe(false);
    expect(isHackerOrchestrationActive({ ...base, mode: "ask" })).toBe(false);
    expect(isHackerOrchestrationActive({ ...base, mode: "plan" })).toBe(false);
    expect(isHackerOrchestrationActive({ ...base, isPlanMode: true })).toBe(false);
    expect(isHackerOrchestrationActive({ ...base, orchestrationEnabled: false })).toBe(false);
    expect(isHackerOrchestrationActive({ ...base, featureEnabled: false })).toBe(false);
  });

  it("recognizes exactly the five hacker roles", () => {
    expect(HACKER_ROLES.every(isHackerRole)).toBe(true);
    expect(isHackerRole("research")).toBe(false);
    expect(isHackerRole(undefined)).toBe(false);
  });
});

describe("developer and solo hacker invariants", () => {
  it("uses highest reasoning by default and matches main when route matches in both identities", () => {
    expect(subagentReasoning("research")).toBe(highestReasoningPreference);
    expect(subagentReasoning("implement")).toBe(highestReasoningPreference);
    expect(SUBAGENT_CALL_LIMITS).toEqual({ research: 150, implement: 300 });
    expect(DEFAULT_SUBAGENT_CAPACITY).toBe(6);
    expect(MAX_SUBAGENT_CAPACITY).toBe(15);
  });

  it("never runs a hacker role on the lowest reasoning preference", () => {
    for (const role of HACKER_ROLES) {
      const preference = hackerRoleReasoning(role)("openai", "gpt-5");
      expect(preference.enabled).toBe(true);
      expect(preference.effort).not.toBe("none");
    }
    expect(hackerRoleReasoning("hacker_tester")("openai", "gpt-5")).toEqual(highestReasoningPreference("openai", "gpt-5"));
    expect(hackerRoleReasoning("hacker_reviewer")("openai", "gpt-5")).toEqual(highestReasoningPreference("openai", "gpt-5"));
    expect(hackerRoleReasoning("hacker_validator")("openai", "gpt-5")).toEqual(highestReasoningPreference("openai", "gpt-5"));
  });
});

describe("role-aware worker budgets", () => {
  it("uses hacker call limits for hacker roles and keeps developer limits", () => {
    expect(workerLimits({ mode: "research" }).calls).toBe(150);
    expect(workerLimits({ mode: "implement" }).calls).toBe(300);
    expect(workerLimits({ role: "hacker_recon" }).calls).toBe(400);
    expect(workerLimits({ role: "hacker_tester" }).calls).toBe(300);
    expect(workerLimits({ role: "hacker_reviewer" }).calls).toBe(200);
    expect(workerLimits({ role: "hacker_validator" }).calls).toBe(150);
    expect(workerLimits({ role: "hacker_reporter" }).calls).toBe(100);
    expect(workerLimits({ role: "hacker_recon", maxToolCalls: 120 }).calls).toBe(120);
    expect(() => workerLimits({ role: "hacker_reporter", maxToolCalls: 101 })).toThrow(/1 to 100/);
    expect(() => workerLimits({ mode: "research", maxToolCalls: 151 })).toThrow(/1 to 150/);
  });

  it("reports remaining time and settlement thresholds", () => {
    const slice = new WorkerSlice({ ...recon, maxToolCalls: 10 });
    expect(slice.remainingCalls).toBe(10);
    expect(slice.remainingMs).toBeGreaterThan(0);
    expect(slice.remainingMs).toBeLessThanOrEqual(30 * 60_000);
    slice.close();
    expect(settlementThreshold(10)).toEqual({ calls: 7, remainingMs: 60_000 });
    expect(settlementThreshold(2)).toEqual({ calls: 1, remainingMs: 60_000 });
  });
});

describe("hacker assignment metadata", () => {
  it("preserves hacker fields through start and snapshot", async () => {
    const { manager, work } = controlled();
    const run = manager.start(recon);
    expect(run).toMatchObject({
      role: "hacker_recon", targetDir: "/tmp/target", targetScope: scope, requiredReferences: ["operations.md"],
      parentFindingIds: ["F-01"], cleanRoom: false, reviewState: "queued", reviewPriority: 1, lintRetries: 0,
    });
    expect(run.maxToolCalls).toBeUndefined();
    await tick();
    expect(work[0]!.input.run.role).toBe("hacker_recon");
    expect(work[0]!.input.run.targetDir).toBe("/tmp/target");
  });

  it("accepts a 400-call recon budget and rejects an invalid role", () => {
    const { manager } = controlled();
    expect(manager.start({ ...recon, maxToolCalls: HACKER_CALL_LIMITS.hacker_recon }).maxToolCalls).toBe(400);
    expect(() => manager.start({ ...recon, role: "hacker_unknown" as never })).toThrow(/role/);
  });

  it("reconciles capacity for hacker orchestration and restores the user limit", () => {
    const { manager } = controlled();
    expect(manager.capacity).toBe(6);
    manager.reconcileHackerCapacity(true);
    expect(manager.capacity).toBe(6);
    expect(manager.userCapacity).toBe(6);
    manager.setCapacity(2);
    expect(manager.capacity).toBe(2);
    expect(manager.userCapacity).toBe(2);
    manager.reconcileHackerCapacity(false);
    expect(manager.capacity).toBe(2);
    manager.setCapacity(6);
    manager.reconcileHackerCapacity(true);
    expect(manager.capacity).toBe(6);
  });

  it("reports hacker siblings with role and target scope", async () => {
    const { manager, work } = controlled();
    manager.start(recon);
    manager.start({ ...recon, title: "Tester", role: "hacker_tester", targetScope: { ...scope, surfaceIds: ["S-002"], hosts: ["admin.example.test"], routePrefixes: ["/admin"], vulnFamilies: ["auth"] } });
    await tick();
    const siblings = work[1]!.input.siblings?.() ?? [];
    expect(siblings).toHaveLength(1);
    expect(siblings[0]).toMatchObject({ role: "hacker_recon", targetScope: scope });
  });

  it("blocks main-agent writes to surfaces owned by a running hacker child", async () => {
    const { manager } = controlled();
    const run = manager.start(recon);
    expect(manager.ownerOf("/tmp/target/surfaces/S-001-login.md")?.id).toBe(run.id);
    expect(manager.ownerOf("/tmp/target/surfaces/S-002-admin.md")).toBeUndefined();
    expect(manager.ownerOf("/tmp/target/ledger.md")).toBeUndefined();
  });
});

describe("identity switch guard", () => {
  function setup(sessionId: string) {
    const session = new SessionController({
      sessionId,
      provider: "openai",
      model: "test-model",
      emit: () => undefined,
      agent: {
        async runTurn() {
          return createTurnOutcome({ status: "succeeded", answer: "done", steps: 0, remainingCriteria: [] });
        },
      },
      persistence: {
        async saveSession() {},
        async loadPlan() { return undefined; },
        async savePlan() {},
        async deletePlan() {},
      },
    });
    sessions.push(session);
    return session;
  }

  it("refuses to switch identity while an unacknowledged hacker report remains", () => {
    const sessionId = `hacker-identity-guard-${++parentCounter}`;
    const targetDir = mkdtempSync(join(tmpdir(), "clai-baseline-guard-"));
    tempDirs.push(targetDir);
    createSubagentStore().save({
      id: "hacker-child", parentSessionId: sessionId, title: "Recon", prompt: "Map the estate",
      cwd: targetDir, provider: "openai", model: "test-model", attempt: 1, status: "completed",
      report: "Status: complete\n## Summary\nDone", recovery: "history", createdAt: 1, updatedAt: 1, events: [],
      role: "hacker_recon", targetDir,
    });
    const session = setup(`hacker-identity-guard-${++parentCounter}`);
    session.loadHistory([], { sessionId, identity: "hacker" });
    expect(existsSync(join(targetDir, ".clai-orchestration", "leases.json"))).toBe(false);
    expect(session.identity).toBe("hacker");
    expect(session.subagents.pendingResults()).toHaveLength(1);
    expect(session.setIdentity("developer")).toBe(false);
    expect(session.identity).toBe("hacker");
    session.subagents.acknowledgeResult("hacker-child", 1);
    expect(session.setIdentity("developer")).toBe(true);
  });

  it("keeps the same default capacity across orchestration toggles", () => {
    const session = setup(`hacker-capacity-${++parentCounter}`);
    session.setIdentity("hacker");
    session.setOrchestrationEnabled(true);
    expect(session.subagents.capacity).toBe(6);
    session.setOrchestrationEnabled(false);
    expect(session.subagents.capacity).toBe(6);
  });
});

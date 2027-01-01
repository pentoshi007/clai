import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import { runSubagentTool } from "../../src/agent/subagents/tools.js";
import { OrchestrationStore } from "../../src/agent/subagents/orchestration-store.js";
import { createToolRouting } from "../../src/agent/turn/tool-routing.js";
import type { OrchestrationState, TargetScopeClaim } from "../../src/agent/subagents/hacker-types.js";
import type { SubagentWorkerInput } from "../../src/agent/subagents/types.js";

const dirs: string[] = [];
const managers: SubagentManager[] = [];
const tick = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

afterEach(async () => {
  for (const manager of managers.splice(0)) manager.dispose();
  await tick();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const scope: TargetScopeClaim = {
  surfaceIds: ["S-001"], hosts: ["api.example.test"], routePrefixes: ["/v1/users"], vulnFamilies: ["idor"],
  accountIds: ["acct-a"], leaseMode: "read_only", requiresBrowser: false, requiresOtpMail: false,
};

function setup() {
  const targetDir = mkdtempSync(join(tmpdir(), "clai-tools-"));
  dirs.push(targetDir);
  const work: { input: SubagentWorkerInput; resolve: (report: string) => void }[] = [];
  const manager = new SubagentManager(`tools-parent-${managers.length}`, {
    worker: (input) => new Promise<string>((resolve) => { work.push({ input, resolve }); }),
  });
  managers.push(manager);
  manager.setEnabled(true);
  manager.reconcileHackerCapacity(true);
  const context = { manager, provider: "openai" as const, model: "test", cwd: targetDir, mode: "agent", hackerOrchestration: true };
  return { targetDir, manager, work, context };
}

const signal = new AbortController().signal;

describe("hacker orchestration tools", () => {
  it("starts a hacker child with role metadata and validates role call limits", async () => {
    const { manager, context, targetDir } = setup();
    const started = await runSubagentTool({
      name: "subagent.start",
      args: {
        title: "Recon", prompt: "Map the estate", role: "hacker_recon", targetDir, targetScope: scope,
        requiredReferences: ["operations.md"], parentFindingIds: ["F-01"], cleanRoom: false, priority: 1, maxToolCalls: 400,
      },
    }, context, signal);
    expect(started.ok).toBe(true);
    const payload = JSON.parse(started.output.split("\n").slice(1).join("\n"));
    expect(payload).toMatchObject({ role: "hacker_recon", maxToolCalls: 400, reviewPriority: 1, targetScope: { surfaceIds: ["S-001"] } });
    const tooMany = await runSubagentTool({
      name: "subagent.start",
      args: { title: "Recon 2", prompt: "Map", role: "hacker_recon", targetDir, maxToolCalls: 401 },
    }, context, signal);
    expect(tooMany.ok).toBe(false);
    expect(tooMany.output).toContain("1 to 400");
    const denied = await runSubagentTool({
      name: "subagent.start",
      args: { title: "Recon 3", prompt: "Map", role: "hacker_recon", targetDir },
    }, { ...context, hackerOrchestration: false }, signal);
    expect(denied.ok).toBe(false);
    expect(denied.output).toContain("hacker orchestration");
    expect(manager.list()).toHaveLength(1);
  });

  it("closes the active review and reports orchestration status", async () => {
    const { manager, context, targetDir, work } = setup();
    const store = new OrchestrationStore(targetDir);
    const state: OrchestrationState = {
      schemaVersion: 1, sessionId: manager.parentSessionId, targetDir, engagementType: "bug_bounty", phase: "testing", reconRevisions: 1,
      reviewerRounds: 0, coverageEpoch: 1, maxConcurrent: 3,
      partitions: [{ id: "p1", title: "p1", category: "web", priority: 1, targetScope: { ...scope, surfaceIds: ["S-002"] }, requiredReferences: [], brief: "", status: "queued", dependsOn: [], phaseLane: "standard" }],
      reviewQueue: [],
      findings: [], capabilities: [], deadEnds: [], frontier: [], reviewerHistory: [], updatedAt: 1,
    };
    store.saveState(state);
    const started = await runSubagentTool({
      name: "subagent.start",
      args: { title: "Tester", prompt: "Test", role: "hacker_tester", targetDir, targetScope: scope },
    }, context, signal);
    const childId = JSON.parse(started.output.split("\n").slice(1).join("\n")).id as string;
    work[0]!.resolve("Status: complete\n## Summary\nDone\n## Findings\nNone\n## Coverage\nReviewed\n## Files\nNone\n## Debrief\nNo gaps");
    await manager.wait(childId);
    expect(manager.get(childId)?.status).toBe("completed");
    manager.beginReview(childId, 1);
    expect(store.loadState()?.activeReviewKey).toBe(`${childId}:1`);
    const done = await runSubagentTool({ name: "subagent.reviewDone", args: { id: childId, attempt: 1, verdict: "reopen_recon", note: "missing JS review" } }, context, signal);
    expect(done.ok).toBe(true);
    expect(done.output).toContain("\"phase\":\"recon\"");
    expect(store.loadState()?.activeReviewKey).toBeUndefined();
    expect(store.loadState()?.reviewQueue[0]?.state).toBe("accepted");
    const status = await runSubagentTool({ name: "orchestration.status", args: {} }, context, signal);
    expect(status.ok).toBe(true);
    expect(status.output).toContain("\"phase\":\"recon\"");
    expect(status.output).toContain("\"pendingPartitions\":1");
    expect(manager.list()).toHaveLength(1);
  });

  it("reads a stored debrief and blocks subagent.integrate in hacker orchestration", async () => {
    const { context, targetDir } = setup();
    const store = new OrchestrationStore(targetDir);
    store.writeDebrief("child-1", 1, { falsifiedClaims: [], observedDeltas: [], adjacentPivots: [], spinoffSurfaces: ["admin.example.test"], createdFiles: [], excludedEntries: 0 });
    const started = await runSubagentTool({
      name: "subagent.start",
      args: { title: "Tester", prompt: "Test", role: "hacker_tester", targetDir, targetScope: scope },
    }, context, signal);
    const childId = JSON.parse(started.output.split("\n").slice(1).join("\n")).id as string;
    store.writeDebrief(childId, 1, { falsifiedClaims: [], observedDeltas: [], adjacentPivots: [], spinoffSurfaces: ["admin.example.test"], createdFiles: [], excludedEntries: 0 });
    const debrief = await runSubagentTool({ name: "subagent.read", args: { id: childId, attempt: 1, view: "debrief" } }, context, signal);
    expect(debrief.ok).toBe(true);
    expect(debrief.output).toContain("admin.example.test");
    const integrate = await runSubagentTool({ name: "subagent.integrate", args: { id: childId, attempt: 1, action: "apply" } }, context, signal);
    expect(integrate.ok).toBe(false);
    expect(integrate.output).toContain("unavailable in hacker orchestration");
  });

  it("exposes reviewDone and orchestration.status only in hacker orchestrated routing and hides integrate", () => {
    const hacker = createToolRouting({ mode: "agent", identity: "hacker", mcpPresent: false, subagents: true, toolCalling: "native", useCompactSystemPrompt: () => false });
    const names = hacker.routeToolNames("openai", "gpt-5");
    const start = hacker.selectToolDefs(true, false, "openai", "gpt-5")!.find(tool => tool.name === "subagent.start")!;
    expect(start.parameters.properties.maxToolCalls.maximum).toBe(400);
    expect(names).toContain("subagent.reviewDone");
    expect(names).toContain("orchestration.status");
    expect(names).not.toContain("subagent.integrate");
    expect(names).toContain("turn.end");
    const developer = createToolRouting({ mode: "agent", identity: "developer", mcpPresent: false, subagents: true, toolCalling: "native", useCompactSystemPrompt: () => false });
    const devNames = developer.routeToolNames("openai", "gpt-5");
    expect(devNames).toContain("subagent.integrate");
    expect(devNames).not.toContain("subagent.reviewDone");
    expect(devNames).not.toContain("orchestration.status");
  });
});

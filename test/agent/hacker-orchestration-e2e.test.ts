import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import { SubagentInbox } from "../../src/agent/turn/subagent-inbox.js";
import { OrchestrationStore } from "../../src/agent/subagents/orchestration-store.js";
import { mergeShard } from "../../src/agent/subagents/shard-merger.js";
import { runSubagentTool } from "../../src/agent/subagents/tools.js";
import type { OrchestrationState, TargetScopeClaim } from "../../src/agent/subagents/hacker-types.js";
import type { SubagentWorkerInput } from "../../src/agent/subagents/types.js";
import type { ChatMessage } from "../../src/types.js";

const dirs: string[] = [];
const managers: SubagentManager[] = [];
const tick = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

afterEach(async () => {
  for (const manager of managers.splice(0)) manager.dispose();
  await tick();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const scope = (id: string, host: string): TargetScopeClaim => ({
  surfaceIds: [id], hosts: [host], routePrefixes: [`/${id}`], vulnFamilies: ["idor"],
  accountIds: [], leaseMode: "read_only", requiresBrowser: false, requiresOtpMail: false,
});

const report = (role: string): string => {
  if (role === "hacker_recon") {
    return ["Status: complete", "## Summary", "Mapped the estate.", "## Surfaces", "S-001 api.example.test", "## Discovery Artifact",
      "wordlist, nested paths, parameters, method matrix, docs/JS reviewed", "## Files", "surfaces/S-001.md", "## Debrief",
      "FALSIFIED_CLAIMS: []", "OBSERVED_DELTAS: []", "ADJACENT_PIVOTS: []", "SPINOFF_SURFACES: []", "CREATED_FILES: []"].join("\n");
  }
  if (role === "hacker_reporter") {
    return ["Status: complete", "## Summary", "Report written.", "## Submission", "submission/F-01-idor/report.md", "## Lint", "pass", "## Debrief",
      "FALSIFIED_CLAIMS: []", "OBSERVED_DELTAS: []", "ADJACENT_PIVOTS: []", "SPINOFF_SURFACES: []", "CREATED_FILES: []"].join("\n");
  }
  if (role === "hacker_validator") {
    return ["Status: complete", "## Summary", "Validated.", "## Verdict", "PASS - reproduced", "## Evidence", "exchange ex-1 and negative control",
      "## Debrief", "FALSIFIED_CLAIMS: []", "OBSERVED_DELTAS: []", "ADJACENT_PIVOTS: []", "SPINOFF_SURFACES: []", "CREATED_FILES: []"].join("\n");
  }
  return ["Status: complete", "## Summary", "Done.", "## Findings", "No findings", "## Coverage", "All tested", "## Files", "runs/x/notes.md",
    "## Debrief", "FALSIFIED_CLAIMS: []", "OBSERVED_DELTAS: []", "ADJACENT_PIVOTS: []", "SPINOFF_SURFACES: []", "CREATED_FILES: []"].join("\n");
};

function setup() {
  const targetDir = mkdtempSync(join(tmpdir(), "clai-e2e-"));
  dirs.push(targetDir);
  mkdirSync(join(targetDir, "surfaces"), { recursive: true });
  writeFileSync(join(targetDir, "surfaces", "S-001-api.md"), "# S-001 api.example.test\n");
  const store = new OrchestrationStore(targetDir);
  const initial: OrchestrationState = {
    schemaVersion: 1, sessionId: "e2e", targetDir, engagementType: "bug_bounty", phase: "recon", reconRevisions: 0,
    reviewerRounds: 0, coverageEpoch: 1, maxConcurrent: 3,
    partitions: ["S-001", "S-002", "S-003", "S-004", "S-005"].map((id, index) => ({
      id: `p${index + 1}`, title: `Partition ${index + 1}`, category: "web", priority: index + 1,
      targetScope: scope(id, `h${index + 1}.example.test`), requiredReferences: [], brief: "", status: "queued", dependsOn: [],
      phaseLane: index === 4 ? "disruptive_tail" as const : "standard" as const,
    })),
    reviewQueue: [], findings: [], capabilities: [], deadEnds: [], frontier: [], reviewerHistory: [], updatedAt: 1,
  };
  store.saveState(initial);
  const work: { input: SubagentWorkerInput; resolve: (report: string) => void }[] = [];
  const manager = new SubagentManager(`e2e-parent-${managers.length}`, {
    worker: (input) => new Promise<string>((resolve) => { work.push({ input, resolve }); }),
  });
  managers.push(manager);
  manager.setEnabled(true);
  manager.reconcileHackerCapacity(true);
  manager.setCapacity(3);
  const context = { manager, provider: "openai" as const, model: "test", cwd: targetDir, mode: "agent", hackerOrchestration: true };
  return { targetDir, store, manager, work, context };
}

async function start(context: Parameters<typeof runSubagentTool>[1], args: Record<string, unknown>): Promise<string> {
  const result = await runSubagentTool({ name: "subagent.start", args: { ...args } }, context, new AbortController().signal);
  if (!result.ok) throw new Error(result.output);
  return JSON.parse(result.output.split("\n").slice(1).join("\n")).id as string;
}

async function settle(manager: SubagentManager, work: { input: SubagentWorkerInput; resolve: (report: string) => void }[], id: string, attempt: number, text: string) {
  for (let index = 0; index < 100; index += 1) {
    const entry = work.find((candidate) => candidate.input.run.id === id && candidate.input.run.attempt === attempt);
    if (entry) { entry.resolve(text); break; }
    await tick();
  }
  for (let index = 0; index < 100; index += 1) {
    const run = manager.get(id, attempt);
    if (run && run.status !== "running" && run.status !== "stopping") return run;
    await tick();
  }
  throw new Error(`child ${id} attempt ${attempt} did not settle`);
}

describe("hacker orchestration end-to-end simulation", () => {
  it("drives recon, disjoint testers, serial review, validation, reporter lint bounce and completion", async () => {
    const { targetDir, store, manager, work, context } = setup();
    const messages: ChatMessage[] = [];
    const inbox = new SubagentInbox(manager, manager.parentSessionId, messages, { hackerMode: true });
    const estimate = { maxRequestTokens: 1_000_000, estimateTokens: () => 0 };

    const reconId = await start(context, { title: "Recon", prompt: "Map", role: "hacker_recon", targetDir, targetScope: scope("S-001", "api.example.test"), maxToolCalls: 400 });
    await settle(manager, work, reconId, 1, report("hacker_recon"));
    const reconReview = inbox.prepare(estimate);
    expect(reconReview).toHaveLength(1);
    inbox.acknowledge(reconReview, [reconReview[0]!.message]);
    await runSubagentTool({ name: "subagent.reviewDone", args: { id: reconId, attempt: 1, verdict: "accepted" } }, context, new AbortController().signal);
    const merged = mergeShard({ store, childId: reconId, attempt: 1, rebuildSurfaces: true });
    expect(merged.surfacesIndexed).toBe(1);

    const testers = await Promise.all([
      start(context, { title: "T1", prompt: "Test 1", role: "hacker_tester", targetDir, targetScope: scope("S-002", "h1.example.test"), priority: 2 }),
      start(context, { title: "T2", prompt: "Test 2", role: "hacker_tester", targetDir, targetScope: scope("S-003", "h2.example.test"), priority: 0 }),
      start(context, { title: "T3", prompt: "Test 3", role: "hacker_tester", targetDir, targetScope: scope("S-004", "h3.example.test"), priority: 1 }),
    ]);
    const fourth = await runSubagentTool({ name: "subagent.start", args: { title: "T4", prompt: "Test 4", role: "hacker_tester", targetDir, targetScope: scope("S-005", "h4.example.test") } }, context, new AbortController().signal);
    expect(fourth.ok).toBe(false);
    expect(fourth.output).toContain("hacker_tester allows at most 3");
    manager.setCapacity(4);
    const reviewerId = await start(context, { title: "Reviewer", prompt: "Review", role: "hacker_reviewer", targetDir, targetScope: scope("S-009", "review.example.test") });
    expect(manager.list().filter((run) => run.status === "running")).toHaveLength(4);

    for (const id of testers) await settle(manager, work, id, 1, report("hacker_tester"));
    const order: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const delivery = inbox.prepare(estimate);
      expect(delivery).toHaveLength(1);
      order.push(delivery[0]!.id);
      inbox.acknowledge(delivery, [delivery[0]!.message]);
      await runSubagentTool({ name: "subagent.reviewDone", args: { id: delivery[0]!.id, attempt: 1, verdict: "accepted" } }, context, new AbortController().signal);
    }
    expect(order).toEqual([testers[1], testers[2], testers[0]]);

    await settle(manager, work, reviewerId, 1, report("hacker_reviewer"));
    const reviewDelivery = inbox.prepare(estimate);
    expect(reviewDelivery[0]!.id).toBe(reviewerId);
    inbox.acknowledge(reviewDelivery, [reviewDelivery[0]!.message]);
    await runSubagentTool({ name: "subagent.reviewDone", args: { id: reviewerId, attempt: 1, verdict: "accepted" } }, context, new AbortController().signal);

    const validatorId = await start(context, { title: "Validator", prompt: "Validate F-01", role: "hacker_validator", targetDir, targetScope: scope("S-010", "validate.example.test"), parentFindingIds: ["F-01"], cleanRoom: true });
    await settle(manager, work, validatorId, 1, report("hacker_validator"));
    expect(manager.get(validatorId)?.status).toBe("completed");
    const validationDelivery = inbox.prepare(estimate);
    inbox.acknowledge(validationDelivery, [validationDelivery[0]!.message]);
    await runSubagentTool({ name: "subagent.reviewDone", args: { id: validatorId, attempt: 1, verdict: "accepted" } }, context, new AbortController().signal);

    const submissionDir = join(targetDir, "submission", "F-01-idor");
    mkdirSync(submissionDir, { recursive: true });
    writeFileSync(join(submissionDir, "report.md"), "HIGH\nLeaked /Users/alice/notes.md\n");
    const state = store.loadState()!;
    store.saveState({ ...state, findings: [{ id: "F-01", fingerprint: "fp", vulnClass: "idor", host: "api.example.test", method: "GET", routeTemplate: "/v1/users/:id", param: "id", principal: "user-a", severity: "HIGH", proofBasis: "executed-live", measuredImpact: "read 3 users", evidenceRefs: ["evidence/a"], evidenceVersion: 1, sourceChildId: testers[0]! }] });
    const reporterId = await start(context, { title: "Reporter", prompt: "Write F-01", role: "hacker_reporter", targetDir, targetScope: scope("S-011", "report.example.test"), parentFindingIds: ["F-01"] });
    await settle(manager, work, reporterId, 1, report("hacker_reporter"));
    expect(manager.get(reporterId)?.lintRetries).toBe(1);
    writeFileSync(join(submissionDir, "report.md"), "HIGH\n\n## Summary\nCross-tenant invoice read.\n");
    await settle(manager, work, reporterId, 2, report("hacker_reporter"));
    expect(store.loadState()?.findings[0]?.reportEvidenceVersion).toBe(1);
    expect(store.loadState()?.findings[0]?.submissionDir).toBe(submissionDir);

    const runs = manager.list();
    expect(runs.every((run) => run.workspace === undefined)).toBe(true);
    expect(runs.every((run) => run.role !== undefined)).toBe(true);
    expect(runs.some((run) => run.report?.includes("turn.end"))).toBe(false);
  });
});

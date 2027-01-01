import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import { OrchestrationStore } from "../../src/agent/subagents/orchestration-store.js";
import { HackerScopeGuard, isOutboundTargetCall } from "../../src/agent/subagents/hacker-scope-guard.js";
import { HackerLeaseRegistry } from "../../src/agent/subagents/hacker-leases.js";
import { HackerReferenceGate, supermanReferencePath } from "../../src/agent/subagents/hacker-references.js";
import { executeHackerCall, formatHackerOutput, type HackerCallContext } from "../../src/agent/subagents/hacker-tools.js";
import { SessionTools } from "../../src/agent/subagents/session-tools.js";
import { subagentWriteOwner, runSubagentTool } from "../../src/agent/subagents/tools.js";
import { mergeShard } from "../../src/agent/subagents/shard-merger.js";
import { compareProofStrength } from "../../src/agent/subagents/hacker-engines/finding-fingerprint.js";
import { lintSubmission } from "../../src/agent/subagents/hacker-engines/submission-linter.js";
import { lintReporterSubmission } from "../../src/agent/subagents/reporter-lint.js";
import { parseDebrief } from "../../src/agent/subagents/hacker-engines/debrief-parser.js";
import { buildEngagementSummary } from "../../src/agent/subagents/engagement-summary.js";
import { SubagentInbox } from "../../src/agent/turn/subagent-inbox.js";
import { saveSessionScope, releaseSessionScope } from "../../src/store/scope.js";
import { agentInfoRows } from "../../src/ui-core/agents/agent-info.js";
import { handleOrchestration } from "../../src/ui-core/commands/subagent-commands.js";
import type { AppServices } from "../../src/ui-core/bootstrap/composition-root.js";
import type { FindingRecord, OrchestrationState, TargetScopeClaim } from "../../src/agent/subagents/hacker-types.js";
import type { SubagentWorkerInput } from "../../src/agent/subagents/types.js";
import type { ChatMessage } from "../../src/types.js";

const dirs: string[] = [];
const managers: SubagentManager[] = [];
const scopes: string[] = [];
const tick = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "clai-hfix-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const manager of managers.splice(0)) manager.dispose();
  for (const sessionId of scopes.splice(0)) await releaseSessionScope(sessionId).catch(() => undefined);
  await tick();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const scope = (id: string, host: string, overrides: Partial<TargetScopeClaim> = {}): TargetScopeClaim => ({
  surfaceIds: [id], hosts: [host], routePrefixes: [`/${id}`], vulnFamilies: ["idor"],
  accountIds: [], leaseMode: "read_only", requiresBrowser: false, requiresOtpMail: false, ...overrides,
});

const emptyState = (targetDir: string): OrchestrationState => ({
  schemaVersion: 1, sessionId: "s", targetDir, engagementType: "bug_bounty", phase: "testing", reconRevisions: 0,
  reviewerRounds: 0, coverageEpoch: 1, maxConcurrent: 3, partitions: [], reviewQueue: [], findings: [],
  capabilities: [], deadEnds: [], frontier: [], reviewerHistory: [], updatedAt: 1,
});

describe("hacker orchestration review fixes", () => {
  it("resolves /scope against the parent session id and allows wildcard recon surface writes", async () => {
    const parentId = `scope-parent-${Date.now()}`;
    scopes.push(parentId);
    await saveSessionScope(parentId, { authorizedTargets: ["allowed.example.test"], excludedTargets: ["banned.example.test"] });
    const targetDir = tempDir();
    const runDir = join(targetDir, ".clai-orchestration", "runs", "r1");
    const sharedDir = join(targetDir, "shared");
    mkdirSync(join(targetDir, "surfaces"), { recursive: true });
    const reconGuard = new HackerScopeGuard({
      role: "hacker_recon", targetDir, runDir, sharedDir, ownedSurfaceIds: ["estate"], sessionId: parentId,
    });
    await expect(reconGuard.authorize({ name: "shell.exec", args: { command: "curl https://allowed.example.test/" } })).resolves.toBeTypeOf("function");
    await expect(reconGuard.authorize({ name: "shell.exec", args: { command: "curl https://other.example.test/" } })).rejects.toThrow(/OUT_OF_SCOPE/);
    await expect(reconGuard.authorize({ name: "web.fetch", args: { url: "https://banned.example.test/" } })).rejects.toThrow(/explicitly excluded/);
    await expect(reconGuard.authorize({ name: "fs.write", args: { path: join(targetDir, "surfaces", "S-001-login.md") } })).resolves.toBeTypeOf("function");
    await expect(reconGuard.authorize({ name: "fs.write", args: { path: join(targetDir, "surfaces", "index.md") } })).rejects.toThrow(/Write denied/);
    const testerGuard = new HackerScopeGuard({
      role: "hacker_tester", targetDir, runDir, sharedDir, ownedSurfaceIds: ["S-001"], sessionId: parentId,
    });
    await expect(testerGuard.authorize({ name: "fs.write", args: { path: join(targetDir, "surfaces", "S-002-admin.md") } })).rejects.toThrow(/Write denied/);
  });

  it("does not double-wrap tool outputs, bounds fs.read to allowance, and tracks multi-file reads", async () => {
    const targetDir = tempDir();
    const runDir = join(targetDir, ".clai-orchestration", "runs", "c1");
    const sharedDir = join(targetDir, "shared");
    const ctx: HackerCallContext = {
      role: "hacker_tester", targetDir, runDir, sharedDir, ownedSurfaceIds: ["S-001"],
      requiredReferences: ["operations.md", "web-api.md"], sessionId: "parent",
      references: new HackerReferenceGate(),
      scopeGuard: new HackerScopeGuard({ role: "hacker_tester", targetDir, runDir, sharedDir, ownedSurfaceIds: ["S-001"], sessionId: "parent", loadScope: async () => undefined }),
    };
    const raw = await executeHackerCall(ctx, { name: "skill.load", args: { name: "x" } }, async () => ({ ok: true, output: "FULL_SKILL_BODY", skillDocument: true }), {});
    expect(raw.output).toBe("FULL_SKILL_BODY");
    expect(raw.skillDocument).toBe(true);
    const formatted = formatHackerOutput("skill.load", raw, 100);
    expect(formatted.output).toBe("Success: FULL_SKILL_BODY");
    expect(formatted.output).not.toContain("Success: Success:");
    const clippedRead = formatHackerOutput("fs.read", { ok: true, output: "x".repeat(10_000) }, 1_000);
    expect(clippedRead.output.length).toBeLessThanOrEqual(1_000);
    const ops = supermanReferencePath("operations.md")!;
    const api = supermanReferencePath("web-api.md")!;
    await executeHackerCall(ctx, { name: "fs.read", args: { files: [{ path: ops }, { path: api }] } }, async () => ({
      ok: true,
      output: `# fs.read file=1/2 path="${ops}" status=ok\nbody\n# end fs.read file=1/2\n# fs.read file=2/2 path="${api}" status=ok\nbody\n# end fs.read file=2/2`,
    }), {});
    expect(ctx.references.hasAll(["operations.md", "web-api.md"])).toBe(true);
  });

  it("protects hacker shards and shell writes in ownerOf and requires targetScope for testers", async () => {
    const targetDir = tempDir();
    const manager = new SubagentManager(`own-${Date.now()}`, { worker: () => new Promise<string>(() => undefined) });
    managers.push(manager);
    manager.setEnabled(true);
    manager.reconcileHackerCapacity(true);
    const context = { manager, provider: "openai" as const, model: "test", cwd: targetDir, mode: "agent", hackerOrchestration: true };
    const missing = await runSubagentTool({ name: "subagent.start", args: { title: "NoScope", prompt: "x", role: "hacker_tester", targetDir } }, context, new AbortController().signal);
    expect(missing.ok).toBe(false);
    expect(missing.output).toContain("targetScope");
    const recon = manager.start({ title: "Recon", prompt: "Map", cwd: targetDir, provider: "openai", model: "test", role: "hacker_recon", targetDir });
    expect(manager.hasActiveWriters).toBe(true);
    expect(() => manager.start({ title: "Recon 2", prompt: "Map 2", cwd: targetDir, provider: "openai", model: "test", role: "hacker_recon", targetDir })).toThrow(/Role capacity reached/);
    expect(subagentWriteOwner(manager, { name: "fs.write", args: { path: join(targetDir, ".clai-orchestration", "runs", recon.id, "notes.md"), content: "x" } })?.id).toBe(recon.id);
    expect(subagentWriteOwner(manager, { name: "fs.write", args: { path: join(targetDir, "surfaces", "S-005-api.md"), content: "x" } })?.id).toBe(recon.id);
  });

  it("keeps binary evidence intact, prevents DUP_BETTER downgrade, and deduplicates shard merges", () => {
    const targetDir = tempDir();
    const store = new OrchestrationStore(targetDir);
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00, 0xfe]);
    const saved = store.writeEvidence("child-1", "shot.png", bytes);
    expect(readFileSync(saved).equals(bytes)).toBe(true);
    const weak = { proofBasis: "static-analysis-unexecuted" as const, measuredImpact: "", evidenceRefs: ["a", "b", "c"] };
    const strong = { proofBasis: "executed-live" as const, measuredImpact: "real impact", evidenceRefs: ["a"] };
    expect(compareProofStrength(strong, weak).verdict).toBe("DUP");
    mergeShard({
      store, childId: "c1", attempt: 1,
      findings: [{ vulnClass: "idor", host: "api.example.test", method: "GET", routeTemplate: "/v1/users/1", param: "id", principal: "u1", severity: "CRITICAL", proofBasis: "executed-live", measuredImpact: "live read", evidenceRefs: ["e1"], title: "IDOR" }],
      evidence: [{ name: "raw.bin", content: bytes }],
      deadEnds: [{ id: "d1", intent: "i", vector: "v", host: "h", routeTemplate: "/", principal: "p", blocker: "b", unproven: true, evidence: "e", reopenIf: "r", closedAt: 1 }],
    });
    mergeShard({
      store, childId: "c2", attempt: 1,
      findings: [{ vulnClass: "idor", host: "api.example.test", method: "GET", routeTemplate: "/v1/users/2", param: "id", principal: "u1", severity: "LOW", proofBasis: "static-analysis-unexecuted", measuredImpact: "weak", evidenceRefs: ["e2"], title: "IDOR" }],
      deadEnds: [{ id: "d1", intent: "i", vector: "v", host: "h", routeTemplate: "/", principal: "p", blocker: "b", unproven: true, evidence: "e", reopenIf: "r", closedAt: 1 }],
    });
    const merged = store.loadState()!;
    expect(merged.findings[0]?.severity).toBe("CRITICAL");
    expect(merged.findings[0]?.proofBasis).toBe("executed-live");
    expect(merged.deadEnds).toHaveLength(1);
    const idx = JSON.parse(readFileSync(join(targetDir, "evidence", "index.jsonl"), "utf8").trim()) as { path: string };
    expect(readFileSync(join(targetDir, idx.path)).equals(bytes)).toBe(true);
  });

  it("handles linter traversal, absolute paths, JWTs, missing report bounce, and debrief prose mentions", () => {
    const lint = lintSubmission({
      report: "HIGH\n![poc](../secret.txt)\n![img](attachments/ok.png \"caption\")\n/tmp/dump.txt\neyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123456",
      exists: (rel) => rel === "ok.png",
    });
    const rules = lint.issues.map((issue) => issue.rule);
    expect(rules).toContain("WORKSPACE_REF");
    expect(rules).toContain("ABSOLUTE_PATH");
    expect(rules).toContain("SECRET_LEAK");
    expect(rules).not.toContain("MISSING_ATTACHMENT");
    const targetDir = tempDir();
    const missingBounce = lintReporterSubmission({ targetDir, report: "Status: complete\n## Summary\nx", parentFindingIds: ["F-01"], lintRetries: 0, state: undefined });
    expect(missingBounce.status).toBe("bounce");
    const debrief = parseDebrief("## Summary\nI logged CREATED_FILES below.\n## Debrief\nCREATED_FILES:\n- runs/c1/a.md\n");
    expect(debrief.createdFiles).toEqual(["runs/c1/a.md"]);
  });

  it("enforces SessionTools allowlist, terminal.send non-network check, disruptive host barrier, UI parity, and reporter queue isolation", async () => {
    const devTools = new SessionTools("s", "developer", { onPlan: () => undefined, allowedTools: new Set(["main.send"]) });
    await expect(devTools.run({ name: "user.ask", args: {} })).rejects.toThrow(/Tool denied: user.ask/);
    expect(isOutboundTargetCall({ name: "terminal.send", args: { text: "cat report.md" } })).toBe(false);
    expect(isOutboundTargetCall({ name: "terminal.send", args: { text: "curl https://api.example.test/" } })).toBe(true);

    const leases = new HackerLeaseRegistry();
    leases.acquire("t1", "hacker_tester", scope("S-1", "api.example.test"));
    expect(() => leases.acquire("t2", "hacker_tester", scope("S-2", "api.example.test", { leaseMode: "disruptive" }), { phaseLane: "disruptive_tail" })).toThrow(/disruptive_tail blocked/);
    leases.clear();
    leases.acquire("r1", "hacker_recon", scope("S-a", "a.example.test"));
    expect(() => leases.assertRoleCapacity("hacker_recon", 1, scope("S-b", "b.example.test"))).toThrow(/at most 1/);

    const targetDir = tempDir();
    const store = new OrchestrationStore(targetDir);
    store.saveState({ ...emptyState(targetDir), findings: [{ id: "F-01", fingerprint: "fp", vulnClass: "idor", host: "h", method: "GET", routeTemplate: "/", param: "id", principal: "p", severity: "HIGH", proofBasis: "executed-live", measuredImpact: "x", evidenceRefs: [], evidenceVersion: 1, sourceChildId: "t1" }] });
    const subDir = join(targetDir, "submission", "F-01-idor");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, "report.md"), "HIGH\n\n## Summary\nValid.\n");
    const work: { input: SubagentWorkerInput; resolve: (r: string) => void }[] = [];
    const manager = new SubagentManager(`rpt-${Date.now()}`, { worker: (input) => new Promise<string>((resolve) => { work.push({ input, resolve }); }) });
    managers.push(manager);
    manager.setEnabled(true);
    const reporter = manager.start({ title: "R1", prompt: "Write", cwd: targetDir, provider: "openai", model: "test", role: "hacker_reporter", targetDir, parentFindingIds: ["F-01"], targetScope: scope("S-r", "r.example.test") });
    await tick();
    work[0]!.resolve("Status: complete\n## Summary\nDone\n## Submission\nsubmission/F-01-idor/report.md\n## Lint\npending automatic check\n## Debrief\nCREATED_FILES:\n- submission/F-01-idor/report.md");
    await manager.wait(reporter.id);
    expect(manager.pendingResults()).toHaveLength(0);
    expect(manager.get(reporter.id)?.reviewState).toBe("accepted");
    expect(manager.get(reporter.id)?.debrief?.createdFiles).toEqual(["submission/F-01-idor/report.md"]);

    const rows = agentInfoRows({ ...reporter, status: "completed" }, Date.now());
    expect(rows.find((row) => row.label === "Status")?.value).toContain("RPT");
    expect(rows.find((row) => row.label === "Status")?.value).not.toContain("research");
    const notice = vi.fn();
    manager.setEnabled(false);
    handleOrchestration({ session: { identity: "hacker", subagents: manager, notice, getState: () => ({ provider: "openai", model: "test" }) } } as unknown as AppServices, { name: "orchestrator", args: "status", raw: "/orchestrator status" } as never);
    expect(notice.mock.calls.at(-1)?.[1]).toContain("off (solo mode)");

    const summary = buildEngagementSummary({
      state: emptyState(targetDir),
      runs: [{ ...reporter, events: [{ sequence: 1, kind: "tool", text: "Calling fs.read", timestamp: 1 }, { sequence: 2, kind: "tool", text: "Success: x", timestamp: 2 }] }],
    });
    expect(summary.toolCalls).toBe(1);
    const inbox = new SubagentInbox(manager, manager.parentSessionId, [] as ChatMessage[], { hackerMode: true });
    expect(inbox.prepare({ maxRequestTokens: 100_000, estimateTokens: () => 0 })).toHaveLength(0);
  });
});

it("invalidates cached reviewedFindings when reporter lint acceptance updates finding report paths", () => {
  const targetDir = tempDir();
  const base = {
    parentSessionId: "parent", attempt: 1, status: "completed" as const, cwd: targetDir, targetDir,
    provider: "openai" as const, model: "test", createdAt: 1, updatedAt: 2, events: [], resultAcknowledged: true,
  };
  const srcRun = { ...base, id: "src-child", title: "Recon", prompt: "Map", role: "hacker_recon" as const };
  const reporterRun = { ...base, id: "rep-child", title: "Report", prompt: "Write", role: "hacker_reporter" as const, parentFindingIds: ["F-01"] };
  const manager = new SubagentManager("parent", { store: { load: () => [srcRun, reporterRun], save: () => undefined, remove: () => undefined } });
  managers.push(manager);
  const store = manager["orchestrationStoreFor"](targetDir);
  const finding: FindingRecord = {
    id: "F-01", fingerprint: "fp-1", vulnClass: "idor", host: "api.example.test", method: "GET", routeTemplate: "/x",
    param: "id", principal: "u1", severity: "HIGH", proofBasis: "executed-live", measuredImpact: "data",
    evidenceRefs: ["e1"], evidenceVersion: 1, sourceChildId: "src-child",
  };
  store.saveState({ ...emptyState(targetDir), sessionId: "parent", findings: [finding] });

  const cached = manager.reviewedFindings;
  expect(cached).toHaveLength(1);
  expect(cached[0]?.reportPath).toBeUndefined();
  expect(manager.reviewedFindings).toBe(cached);

  manager["markReportAccepted"](reporterRun, "submission/F-01-login");
  const refreshed = manager.reviewedFindings;
  expect(refreshed).not.toBe(cached);
  expect(refreshed[0]?.reportPath).toBe("submission/F-01-login/report.md");
  expect(refreshed[0]?.submissionDir).toBe("submission/F-01-login");
});

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import { OrchestrationStore } from "../../src/agent/subagents/orchestration-store.js";
import { HackerScopeGuard, isOutboundTargetCall } from "../../src/agent/subagents/hacker-scope-guard.js";
import { HackerReferenceGate, supermanReferencePath } from "../../src/agent/subagents/hacker-references.js";
import { executeHackerCall, type HackerCallContext } from "../../src/agent/subagents/hacker-tools.js";
import { runSubagentTool, subagentWriteOwner } from "../../src/agent/subagents/tools.js";
import { SubagentInbox } from "../../src/agent/turn/subagent-inbox.js";
import { parseDebrief } from "../../src/agent/subagents/hacker-engines/debrief-parser.js";
import { lintSubmission } from "../../src/agent/subagents/hacker-engines/submission-linter.js";
import { lintReporterSubmission } from "../../src/agent/subagents/reporter-lint.js";
import { buildEngagementSummary } from "../../src/agent/subagents/engagement-summary.js";
import { buildChainGraph } from "../../src/agent/subagents/hacker-engines/chain-graph.js";
import { ProviderPacer } from "../../src/agent/subagents/provider-pacer.js";
import { ProviderError } from "../../src/llm/http.js";
import { createToolRouting } from "../../src/agent/turn/tool-routing.js";
import { getToolDefinitions } from "../../src/tools/definitions.js";
import { saveSessionScope, releaseSessionScope } from "../../src/store/scope.js";
import { evaluateOrchestratorGate } from "../../src/agent/subagents/hacker-orchestrator-gate.js";
import type { OrchestrationState, TargetScopeClaim } from "../../src/agent/subagents/hacker-types.js";
import type { SubagentWorkerInput } from "../../src/agent/subagents/types.js";
import type { ChatMessage } from "../../src/types.js";

const dirs: string[] = [];
const managers: SubagentManager[] = [];
const scopes: string[] = [];

const tick = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "clai-saudit-"));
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
  surfaceIds: id ? [id] : [], hosts: host ? [host] : [], routePrefixes: id ? [`/${id}`] : [], vulnFamilies: ["idor"],
  accountIds: [], leaseMode: "read_only", requiresBrowser: false, requiresOtpMail: false, ...overrides,
});

const REPORTS: Record<string, string> = {
  hacker_recon: ["Status: complete", "## Summary", "Mapped.", "## Surfaces", "S-001", "## Discovery Artifact",
    "wordlist, nested paths, parameters, method matrix, docs/JS", "## Files", "surfaces/S-001.md", "## Debrief", "CREATED_FILES:"].join("\n"),
  hacker_tester: ["Status: complete", "## Summary", "Tested.", "## Findings", "No findings", "## Coverage", "All tested",
    "## Files", "notes", "## Debrief", "FALSIFIED_CLAIMS:", "OBSERVED_DELTAS:", "ADJACENT_PIVOTS:", "SPINOFF_SURFACES:", "CREATED_FILES:"].join("\n"),
  hacker_validator: ["Status: complete", "## Summary", "Validated.", "## Verdict", "PASS - reproduced with control",
    "## Evidence", "exchange ex-1 and negative control", "## Debrief", "CREATED_FILES:"].join("\n"),
};

function controlledManager(targetDir: string) {
  const work: { input: SubagentWorkerInput; resolve: (report: string) => void }[] = [];
  const manager = new SubagentManager(`saudit-${Date.now()}-${managers.length}`, {
    worker: (input) => new Promise<string>((resolve) => { work.push({ input, resolve }); }),
  });
  managers.push(manager);
  manager.setEnabled(true);
  manager.reconcileHackerCapacity(true);
  const start = (title: string, role: string, claim: TargetScopeClaim, extra: Record<string, unknown> = {}) => manager.start({
    title, prompt: `Task ${title}`, cwd: targetDir, targetDir, provider: "openai", model: "test",
    role: role as never, targetScope: claim, ...extra,
  });
  const settle = async (id: string, report: string) => {
    for (let i = 0; i < 50 && !work.some((entry) => entry.input.run.id === id); i += 1) await tick();
    const entry = work.find((candidate) => candidate.input.run.id === id)!;
    entry.resolve(report);
    for (let i = 0; i < 100; i += 1) {
      const run = manager.get(id);
      if (run && run.status !== "running" && run.status !== "stopping") return run;
      await tick();
    }
    throw new Error(`child ${id} did not settle`);
  };
  const context = { manager, provider: "openai" as const, model: "test", cwd: targetDir, mode: "agent", hackerOrchestration: true };
  return { manager, work, start, settle, context, store: new OrchestrationStore(targetDir) };
}

describe("hacker orchestration senior audit — scope and ownership", () => {
  it("does not alternate outbound terminal detection or corrupt URL extraction across calls", async () => {
    const call = { name: "terminal.send", args: { text: "curl https://a.example.test/path" } };
    expect(isOutboundTargetCall(call)).toBe(true);
    expect(isOutboundTargetCall(call)).toBe(true);

    const parentId = `regex-scope-${Date.now()}`;
    scopes.push(parentId);
    await saveSessionScope(parentId, { authorizedTargets: [], excludedTargets: ["banned.example.test"] });
    const targetDir = tempDir();
    const guard = new HackerScopeGuard({
      role: "hacker_tester", targetDir, runDir: join(targetDir, ".clai-orchestration/runs/r"),
      sharedDir: join(targetDir, "shared"), ownedSurfaceIds: ["S-1"], sessionId: parentId,
    });
    isOutboundTargetCall({ name: "terminal.send", args: { text: "curl https://prefix.example.test/" } });
    await expect(guard.authorize({ name: "mcp.call", args: { url: "https://banned.example.test/hit" } })).rejects.toThrow(/explicitly excluded/);
  });

  it("matches main-agent web.fetch scope parity and keeps reviewer offline while allowing public docs", async () => {
    const parentId = `web-scope-${Date.now()}`;
    scopes.push(parentId);
    await saveSessionScope(parentId, { authorizedTargets: ["allowed.example.test"], allowedMethods: ["GET"] });
    const targetDir = tempDir();
    const base = {
      targetDir, runDir: join(targetDir, ".clai-orchestration/runs/r"), sharedDir: join(targetDir, "shared"),
      ownedSurfaceIds: ["S-1"], sessionId: parentId,
    };
    const tester = new HackerScopeGuard({ ...base, role: "hacker_tester" });
    await expect(tester.authorize({ name: "web.fetch", args: { url: "https://unlisted.example.test/" } })).resolves.toBeTypeOf("function");
    await expect(tester.authorize({ name: "web.fetch", args: { url: "https://allowed.example.test/", method: "POST" } })).resolves.toBeTypeOf("function");
    await expect(tester.authorize({ name: "web.fetch", args: { url: "https://allowed.example.test/" } })).resolves.toBeTypeOf("function");

    const reviewer = new HackerScopeGuard({ ...base, role: "hacker_reviewer" });
    await expect(reviewer.authorize({ name: "web.fetch", args: { url: "https://owasp.org/www-community/" } })).resolves.toBeTypeOf("function");
    await expect(reviewer.authorize({ name: "web.fetch", args: { url: "https://allowed.example.test/" } })).rejects.toThrow(/offline/);
  });

  it("applies single-writer write containment to shell redirections as well as fs tools", async () => {
    const targetDir = tempDir();
    const runDir = join(targetDir, ".clai-orchestration/runs/r1");
    const guard = new HackerScopeGuard({
      role: "hacker_tester", targetDir, runDir, sharedDir: join(targetDir, "shared"),
      ownedSurfaceIds: ["S-001"], sessionId: "shell-writes-test", loadScope: async () => undefined,
    });
    await expect(guard.authorize({ name: "shell.exec", args: { command: "echo bad > ledger.md" } })).rejects.toThrow(/Write denied/);
    await expect(guard.authorize({ name: "shell.exec", args: { command: `echo ok > "${join(runDir, "note.txt")}"` } })).resolves.toBeTypeOf("function");
  });

  it("scopes surface ownership to the child targetDir and prevents S-1/S-10 prefix collisions", async () => {
    const targetA = tempDir();
    const targetB = tempDir();
    const { manager, start } = controlledManager(targetA);
    const recon = start("Recon", "hacker_recon", scope("S-1", "a.example.test"));
    expect(subagentWriteOwner(manager, { name: "fs.write", args: { path: join(targetA, "surfaces", "S-1-login.md") } })?.id).toBe(recon.id);
    expect(subagentWriteOwner(manager, { name: "fs.write", args: { path: join(targetB, "surfaces", "S-1-login.md") } })).toBeUndefined();

    const guard = new HackerScopeGuard({
      role: "hacker_recon", targetDir: targetA, runDir: join(targetA, ".clai-orchestration/runs", recon.id),
      sharedDir: join(targetA, "shared"), ownedSurfaceIds: ["S-1"], sessionId: "s", loadScope: async () => undefined,
    });
    await expect(guard.authorize({ name: "fs.write", args: { path: join(targetA, "surfaces", "S-10-other.md") } })).rejects.toThrow(/Write denied/);
  });

  it("enforces exclusive reporter finding leases and requires parentFindingIds for reporters", async () => {
    const targetDir = tempDir();
    const { context } = controlledManager(targetDir);
    const missing = await runSubagentTool({ name: "subagent.start", args: { title: "R", prompt: "write", role: "hacker_reporter", targetDir } }, context, new AbortController().signal);
    expect(missing.ok).toBe(false);

    const first = await runSubagentTool({
      name: "subagent.start",
      args: { title: "R1", prompt: "write", role: "hacker_reporter", targetDir, parentFindingIds: ["F-01"], targetScope: scope("", "report1.example.test") },
    }, context, new AbortController().signal);
    const second = await runSubagentTool({
      name: "subagent.start",
      args: { title: "R2", prompt: "write", role: "hacker_reporter", targetDir, parentFindingIds: ["F-01"], targetScope: scope("", "report2.example.test") },
    }, context, new AbortController().signal);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    expect(second.output).toMatch(/F-01|finding/i);
  });

  it("allows an offline reviewer with overlapping estate scope alongside live testers", async () => {
    const targetDir = tempDir();
    const { manager, start } = controlledManager(targetDir);
    start("T1", "hacker_tester", scope("S-1", "api.example.test"));
    expect(() => start("Review", "hacker_reviewer", scope("S-1", "api.example.test"))).not.toThrow();
    expect(manager.list().filter((run) => run.status === "running")).toHaveLength(2);
  });
});

describe("hacker orchestration senior audit — reference gate and debrief parser", () => {
  it("tracks paged reference coverage without nagging after full reads or passing tail-only reads", async () => {
    const targetDir = tempDir();
    const runDir = join(targetDir, ".clai-orchestration/runs/c1");
    const ctx: HackerCallContext = {
      role: "hacker_tester", targetDir, runDir, sharedDir: join(targetDir, "shared"), ownedSurfaceIds: ["S-001"],
      requiredReferences: ["operations.md"], sessionId: "parent",
      references: new HackerReferenceGate(),
      scopeGuard: new HackerScopeGuard({ role: "hacker_tester", targetDir, runDir, sharedDir: join(targetDir, "shared"), ownedSurfaceIds: ["S-001"], sessionId: "parent", loadScope: async () => undefined }),
    };
    const ops = supermanReferencePath("operations.md")!;
    const readPage = (startLine: number, endLine: number, hasMore: boolean) => executeHackerCall(
      ctx,
      { name: "fs.read", args: { path: ops, offset: startLine, limit: endLine - startLine + 1 } },
      async () => ({ ok: true, output: `# fs.read path=${ops} lines=${startLine}-${endLine} of 307 bytes=43544\nbody\n${hasMore ? `# hasMore=true next={"offset":${endLine + 1},"limit":150}` : "# hasMore=false"}` }),
      {},
    );
    await readPage(200, 307, false);
    expect(ctx.references.hasAll(["operations.md"])).toBe(false);
    await readPage(1, 120, true);
    expect(ctx.references.hasAll(["operations.md"])).toBe(false);
    await readPage(121, 199, true);
    expect(ctx.references.hasAll(["operations.md"])).toBe(true);
    const probe = await executeHackerCall(ctx, { name: "web.fetch", args: { url: "https://example.test" } }, async () => ({ ok: true, output: "ok" }), {});
    expect(probe.output).not.toContain("[Reference reminder]");
  });

  it("parses pipe-formatted debrief fields, ignores mid-word markers, and rejects empty observation scopes", () => {
    const text = [
      "FALSIFIED_CLAIMS:",
      '- claim: SQLi absent on id | evidence: response diff ex-9 | exchangeIds: ex-9 | observation_scope: {"host":"api.example.test","path":"/u","method":"GET","principal":"u1","mode":"anon","untestedDimensions":["POST"]}',
      "- claim: Auth checked MY_CREATED_FILES_X | evidence: ex-10",
      "OBSERVED_DELTAS:",
      "- delta: status changed | field: status | exchangeIds: ex-11",
      "ADJACENT_PIVOTS: []",
      "SPINOFF_SURFACES: []",
      "CREATED_FILES:",
      "- shard/a.md",
    ].join("\n");
    const parsed = parseDebrief(text);
    expect(parsed.falsifiedClaims).toHaveLength(2);
    expect(parsed.falsifiedClaims[0]?.claim).toBe("SQLi absent on id");
    expect(parsed.falsifiedClaims[0]?.evidence).toContain("ex-9");
    expect(parsed.unscopedNegatives).toEqual(["Auth checked MY_CREATED_FILES_X"]);
    expect(parsed.createdFiles).toEqual(["shard/a.md"]);
  });
});

describe("hacker orchestration senior audit — review queue, chit handoff, and state durability", () => {
  it("initializes OrchestrationState automatically, persists review entries, and releases locks cleanly", async () => {
    const targetDir = tempDir();
    const { manager, start, settle, store } = controlledManager(targetDir);
    const run = start("T1", "hacker_tester", scope("S-1", "a.example.test"));
    const initial = store.loadState();
    expect(initial).toBeDefined();
    expect(initial?.sessionId).toBe(manager.parentSessionId);

    await settle(run.id, REPORTS.hacker_tester!);
    expect(store.loadState()?.reviewQueue.some((entry) => entry.childId === run.id && entry.state === "queued")).toBe(true);
    const messages: ChatMessage[] = [];
    const inbox = new SubagentInbox(manager, manager.parentSessionId, messages, { hackerMode: true });
    inbox.prepare({ maxRequestTokens: 100_000, estimateTokens: () => 0 });
    expect(manager.activeReview()?.id).toBe(run.id);
    expect(store.loadState()?.activeReviewKey).toBe(`${run.id}:1`);
  });

  it("only exposes reviewed records belonging to a worker in the current session and directory", async () => {
    const { manager, start, settle, store } = controlledManager(tempDir());
    const run = start("Owned", "hacker_tester", scope("S-1", "a.example.test"));
    const record = {
      id: "record-1", sourceChildId: run.id, title: "Pending review", fingerprint: "sample", vulnClass: "sample",
      host: "a.example.test", method: "GET", routeTemplate: "/", param: "", principal: "", severity: "LOW" as const,
      proofBasis: "executed-lab" as const, measuredImpact: "", evidenceRefs: [], evidenceVersion: 1,
    };
    expect(manager.reviewedFindings).toEqual([]);
    store.saveState({ ...store.loadState()!, findings: [record, { ...record, sourceChildId: "foreign" }] });
    await settle(run.id, REPORTS.hacker_tester!);
    expect(manager.reviewedFindings).toEqual([record]);
    expect(manager.reviewedFindings).toBe(manager.reviewedFindings);
  });

  it("never resurrects an accepted review whose report was not paged through the inbox", async () => {
    const targetDir = tempDir();
    const { manager, start, settle } = controlledManager(targetDir);
    const run = start("T1", "hacker_tester", scope("S-1", "a.example.test"));
    await settle(run.id, REPORTS.hacker_tester!);
    manager.beginReview(run.id, 1);
    manager.completeReview(run.id, 1, "accepted");
    expect(manager.pendingResults()).toHaveLength(0);

    new SubagentInbox(manager, manager.parentSessionId, [] as ChatMessage[], { hackerMode: true });
    expect(manager.pendingResults()).toHaveLength(0);
    expect(manager.get(run.id)?.reviewState).toBe("accepted");
  });

  it("rejects reviewDone on unknown attempts and prevents restart from leaking activeReviewKey", async () => {
    const targetDir = tempDir();
    const { manager, start, settle, context, store } = controlledManager(targetDir);
    const run = start("T1", "hacker_tester", scope("S-1", "a.example.test"));
    await settle(run.id, REPORTS.hacker_tester!);
    const inbox = new SubagentInbox(manager, manager.parentSessionId, [] as ChatMessage[], { hackerMode: true });
    inbox.prepare({ maxRequestTokens: 100_000, estimateTokens: () => 0 });
    const beforePhase = store.loadState()?.phase;

    const bogus = await runSubagentTool({
      name: "subagent.reviewDone", args: { id: run.id, attempt: 99, verdict: "accepted", phase: "complete" },
    }, context, new AbortController().signal);
    expect(bogus.ok).toBe(false);
    expect(store.loadState()?.phase).toBe(beforePhase);
    expect(manager.activeReview()?.id).toBe(run.id);

    const restart = await runSubagentTool({ name: "subagent.restart", args: { id: run.id, attempt: 1, action: "resume" } }, context, new AbortController().signal);
    expect(restart.ok).toBe(true);
    expect(manager.activeReview()).toBeUndefined();
    expect(store.loadState()?.activeReviewKey).toBeUndefined();
  });

  it("prevents developer reviewDone from silently acknowledging developer results", async () => {
    const manager = new SubagentManager(`dev-rd-${Date.now()}`, { worker: async () => "Status: complete\n## Findings\nok\n## Evidence\nhttps://e.test/a:1\n## Next steps\nnone\n## Coverage gaps\nnone" });
    managers.push(manager);
    manager.setEnabled(true);
    const dev = manager.start({ title: "dev", prompt: "inspect", cwd: "/tmp", provider: "openai", model: "test", mode: "research" });
    await manager.wait(dev.id);
    expect(manager.pendingResults()).toHaveLength(1);
    const result = await runSubagentTool(
      { name: "subagent.reviewDone", args: { id: dev.id, attempt: 1, verdict: "accepted" } },
      { manager, provider: "openai", model: "test", cwd: "/tmp", mode: "agent", hackerOrchestration: false },
      new AbortController().signal,
    );
    expect(result.ok).toBe(false);
    expect(manager.pendingResults()).toHaveLength(1);
  });

  it("merges accepted child shard findings and evidence into canonical state on reviewDone", async () => {
    const targetDir = tempDir();
    const { manager, start, settle, context, store } = controlledManager(targetDir);
    const run = start("T1", "hacker_tester", scope("S-1", "api.example.test"));
    const runDir = store.runDir(run.id);
    mkdirSync(join(runDir, "findings-draft"), { recursive: true });
    mkdirSync(join(runDir, "evidence"), { recursive: true });
    writeFileSync(join(runDir, "findings-draft", "one.json"), JSON.stringify({
      vulnClass: "idor", host: "api.example.test", method: "GET", routeTemplate: "/u/1", param: "id", principal: "u1",
      severity: "HIGH", proofBasis: "executed-live", measuredImpact: "read another user", evidenceRefs: ["evidence/poc.txt"], title: "IDOR",
    }));
    writeFileSync(join(runDir, "evidence", "poc.txt"), "proof-bytes");
    await settle(run.id, REPORTS.hacker_tester!);
    const done = await runSubagentTool({ name: "subagent.reviewDone", args: { id: run.id, attempt: 1, verdict: "accepted" } }, context, new AbortController().signal);
    expect(done.ok).toBe(true);
    expect(store.loadState()?.findings[0]?.id).toBe("F-01");
    expect(existsSync(join(targetDir, "findings", "F-01-idor.md"))).toBe(true);
    expect(existsSync(join(targetDir, "evidence", "index.jsonl"))).toBe(true);
  });

  it("records validator verdicts, recon revisions, and accurate unvalidated counts in state", async () => {
    const targetDir = tempDir();
    const { manager, start, settle, store } = controlledManager(targetDir);
    const validator = start("V1", "hacker_validator", scope("", ""), { parentFindingIds: ["F-01"] });
    const seed = store.loadState()!;
    store.saveState({
      ...seed,
      findings: [{ id: "F-01", fingerprint: "fp", vulnClass: "idor", host: "api.example.test", method: "GET", routeTemplate: "/u", param: "id", principal: "u", severity: "HIGH", proofBasis: "executed-live", measuredImpact: "x", evidenceRefs: [], evidenceVersion: 1, sourceChildId: "seed" }],
    });
    expect(manager.orchestrationSummary()?.unvalidatedFindings).toBe(1);
    await settle(validator.id, REPORTS.hacker_validator!);
    expect(store.loadState()?.findings[0]?.validationVerdict).toBe("PASS");
    expect(manager.orchestrationSummary()?.unvalidatedFindings).toBe(0);

    const recon = start("R1", "hacker_recon", scope("", ""));
    await settle(recon.id, REPORTS.hacker_recon!);
    const revisions = store.loadState()?.reconRevisions ?? 0;
    manager.send(recon.id, { text: "Check missing nested routes" });
    for (let i = 0; i < 50 && manager.get(recon.id)?.attempt !== 2; i += 1) await tick();
    expect(store.loadState()?.reconRevisions).toBe(revisions + 1);
  });

  it("yields cleanly from beforeFinal when waiting on live children and when active review awaits chit", async () => {
    const targetDir = tempDir();
    const { manager, start, settle } = controlledManager(targetDir);
    const live = start("Live", "hacker_tester", scope("S-2", "b.example.test"));
    const inbox = new SubagentInbox(manager, manager.parentSessionId, [] as ChatMessage[], { hackerMode: true });
    const yielded = await Promise.race([inbox.beforeFinal(), new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 80))]);
    expect(yielded).toBe(false);
    expect(manager.get(live.id)?.status).toBe("running");

    const done = start("Done", "hacker_tester", scope("S-1", "a.example.test"));
    await settle(done.id, REPORTS.hacker_tester!);
    const messages: ChatMessage[] = [];
    const activeInbox = new SubagentInbox(manager, manager.parentSessionId, messages, { hackerMode: true });
    activeInbox.prepare({ maxRequestTokens: 100_000, estimateTokens: () => 0 });
    activeInbox.acknowledge([], messages);
    const decided = await Promise.race([activeInbox.beforeFinal(), new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 80))]);
    expect(decided).toBe(false);
  });

  it("refills follow-up work deferred by subagent limits automatically when slots free", async () => {
    const targetDir = tempDir();
    const { manager, start, settle, work } = controlledManager(targetDir);
    const a = start("A", "hacker_tester", scope("S-a", "a.example.test"));
    const b = start("B", "hacker_tester", scope("S-b", "b.example.test"));
    await settle(a.id, REPORTS.hacker_tester!);
    manager.setCapacity(1);
    manager.reconcileHackerCapacity(false);

    const sent = manager.send(a.id, { text: "Follow-up on A" });
    expect(sent.attempt).toBe(1);
    manager.markReviewFollowup(a.id, sent.attempt);
    expect(manager.get(a.id)?.inbox?.[0]?.text).toBe("Follow-up on A");
    expect(manager.get(a.id)?.queuedAt).toBeDefined();

    const bIndex = work.findIndex((entry) => entry.input.run.id === b.id);
    work[bIndex]!.resolve(REPORTS.hacker_tester!);
    await manager.wait(b.id);
    for (let i = 0; i < 50 && manager.get(a.id)?.attempt === 1; i += 1) await tick();
    expect(manager.get(a.id)?.attempt).toBe(2);
  });
});

describe("hacker orchestration senior audit — schemas, pacer, engines, and summary", () => {
  it("keeps developer subagent schemas byte-compatible and hacker schemas role-scoped", () => {
    const dev = createToolRouting({ mode: "agent", identity: "developer", mcpPresent: false, subagents: true, toolCalling: undefined, useCompactSystemPrompt: () => false });
    const devNames = dev.routeToolNames("openai", "gpt-5");
    expect(devNames).toContain("subagent.integrate");
    expect(devNames).not.toContain("subagent.reviewDone");
    const devDefs = dev.selectToolDefs(true, false, "openai", "gpt-5")!;
    const devStart = devDefs.find((tool) => tool.name === "subagent.start")!;
    expect(devStart.parameters.properties).not.toHaveProperty("role");
    expect(devStart.parameters.properties?.maxToolCalls).toMatchObject({ maximum: 300 });
    const devRead = devDefs.find((tool) => tool.name === "subagent.read")!;
    expect(devRead.parameters.properties?.view).not.toHaveProperty("enum", expect.arrayContaining(["debrief"]));

    expect(getToolDefinitions().some((tool) => tool.name === "subagent.reviewDone" || tool.name === "orchestration.status")).toBe(false);
    const hacker = createToolRouting({ mode: "agent", identity: "hacker", mcpPresent: false, subagents: true, toolCalling: undefined, useCompactSystemPrompt: () => false });
    const hackerNames = hacker.routeToolNames("openai", "gpt-5");
    expect(hackerNames).toContain("turn.end");
    expect(hackerNames).not.toContain("subagent.integrate");
    expect(hackerNames).toContain("subagent.reviewDone");
    const hackerDefs = hacker.selectToolDefs(true, false, "openai", "gpt-5")!;
    expect(hackerDefs.map((tool) => tool.name).sort()).toEqual(hackerNames.filter((name) => hackerDefs.some((tool) => tool.name === name)).sort());
    const hackerStart = hackerDefs.find((tool) => tool.name === "subagent.start")!;
    expect(hackerStart.parameters.properties).toHaveProperty("role");
    expect(hackerDefs.some((tool) => tool.name === "subagent.reviewDone")).toBe(true);
    expect(hackerDefs.some((tool) => tool.name === "orchestration.status")).toBe(true);
  });

  it("keeps the main stable prompt unchanged when phase or queue state changes", () => {
    const routing = createToolRouting({ mode: "agent", identity: "hacker", mcpPresent: false, subagents: true, toolCalling: undefined, useCompactSystemPrompt: () => false });
    const first = routing.buildStableSystemContent(true, "openai", "gpt-5");
    const second = routing.buildStableSystemContent(true, "openai", "gpt-5");
    expect(second).toBe(first);
  });

  it("honors Retry-After as a minimum and supports skipping retries after partial emission", async () => {
    const pacer = new ProviderPacer({ maxConcurrent: 1, random: () => 0, sleep: async () => undefined });
    expect(pacer.backoffMs(10, 0)).toBeGreaterThanOrEqual(10_000);
    let calls = 0;
    await expect(pacer.run("openai", undefined, async () => {
      calls += 1;
      throw new ProviderError("rate limited", 429);
    }, 3, () => false)).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it("does not let a complete phase label orphan a locked active review", () => {
    const decision = evaluateOrchestratorGate({
      phase: "complete", activeReviewKey: "child-1:1", queuedReviews: 1, liveChildren: 0, freeSlots: 3,
      pendingPartitions: 0, unvalidatedFindings: 0, staleReports: 0, informationalQuery: false, userAborted: false, nudgesUsed: 0,
    });
    expect(decision.allowEnd).toBe(false);
  });

  it("matches normalized capability verbs in chain graph and keeps summary buckets exhaustive", () => {
    const graph = buildChainGraph({
      capabilities: [
        { id: "c1", verb: "Request Internal", object: "metadata", host: "api.a.test", evidence: "e1", status: "held" },
        { id: "c2", verb: "act as admin", object: "console", host: "admin.a.test", evidence: "e2", status: "held" },
      ],
      facts: [],
    });
    expect(graph.unlockedChains.some((chain) => chain.ruleId === "ssrf-internal-admin")).toBe(true);

    const targetDir = tempDir();
    const state: OrchestrationState = {
      schemaVersion: 1, sessionId: "s", targetDir, engagementType: "bug_bounty", phase: "complete", reconRevisions: 0,
      reviewerRounds: 0, coverageEpoch: 1, maxConcurrent: 3, partitions: [], reviewQueue: [], capabilities: [], deadEnds: [], frontier: [], reviewerHistory: [], updatedAt: 1,
      findings: (["PASS", "MERGED", "REJECTED", "NEEDS-EVIDENCE", undefined] as const).map((validationVerdict, index) => ({
        id: `F-0${index + 1}`, fingerprint: `fp${index}`, vulnClass: "idor", host: "h", method: "GET", routeTemplate: "/", param: "id",
        principal: "p", severity: "HIGH", proofBasis: "executed-live", measuredImpact: "m", evidenceRefs: [], evidenceVersion: 1, sourceChildId: "c",
        ...(validationVerdict ? { validationVerdict } : {}),
      })),
    };
    const summary = buildEngagementSummary({ state, runs: [] });
    expect(summary.findings.confirmed + summary.findings.merged + summary.findings.rejected + summary.findings.pending).toBe(summary.findings.total);
  });

  it("blocks submission lint on AI mentions, em dashes, and missing severity, and lints the matching finding directory", () => {
    const dirty = lintSubmission({ report: "As an AI language model — result" });
    expect(dirty.ok).toBe(false);
    for (const rule of ["AI_MENTION", "EM_DASH", "MISSING_SEVERITY"]) {
      const issue = dirty.issues.find((entry) => entry.rule === rule);
      expect(issue?.severity).toBe("error");
      expect(issue?.line).toBeTypeOf("number");
    }

    const targetDir = tempDir();
    mkdirSync(join(targetDir, "submission", "F-01-idor"), { recursive: true });
    mkdirSync(join(targetDir, "submission", "F-02-xss"), { recursive: true });
    writeFileSync(join(targetDir, "submission", "F-01-idor", "report.md"), "HIGH\nValid report");
    writeFileSync(join(targetDir, "submission", "F-02-xss", "report.md"), "");
    const outcome = lintReporterSubmission({
      targetDir, report: "Status: complete\nMentioning submission/F-02-xss for comparison", parentFindingIds: ["F-1"], lintRetries: 0, state: undefined,
    });
    expect(outcome.status).toBe("pass");
    expect(outcome.submissionDir?.endsWith("F-01-idor")).toBe(true);
  });


});

import { isMainAgentTargetCall } from "../../src/agent/subagents/hacker-scope-guard.js";
import { runToolCall } from "../../src/tools/registry.js";
import { jobManager } from "../../src/tools/jobs.js";
import { SessionTools } from "../../src/agent/subagents/session-tools.js";
import { RepeatGuard } from "../../src/agent/subagents/repeat-guard.js";
import { subagentEvidenceHeader, orchestrationContext } from "../../src/agent/subagents/tools.js";
import { ensureSupermanSkillMaterialized } from "../../src/agent/subagents/hacker-references.js";

describe("hacker orchestration senior audit — additional parity and responder proofs", () => {
  it("blocks main-agent target fetches/MCPs/shells by known target scope while allowing public docs and non-target MCP", () => {
    const scope = { authorizedTargets: ["api.engagement.test"], excludedTargets: [] };
    expect(isMainAgentTargetCall({ name: "web.fetch", args: { url: "https://api.engagement.test/login" } }, scope, ["api.engagement.test"])).toBe(true);
    expect(isMainAgentTargetCall({ name: "web.fetch", args: { url: "https://api.known-child.test/x" } }, undefined, ["api.known-child.test"])).toBe(true);
    expect(isMainAgentTargetCall({ name: "web.fetch", args: { url: "https://owasp.org/www-project-top-ten/" } }, undefined, ["api.engagement.test"])).toBe(false);
    expect(isMainAgentTargetCall({ name: "mcp.call", args: { name: "github.search", arguments: { q: "clai" } } }, scope, ["api.engagement.test"])).toBe(false);
    expect(isMainAgentTargetCall({ name: "mcp.call", args: { name: "proxy.replay", arguments: { url: "https://api.engagement.test/a" } } }, scope, ["api.engagement.test"])).toBe(true);
    expect(isMainAgentTargetCall({ name: "shell.exec", args: { command: "curl https://api.engagement.test/" } }, scope, ["api.engagement.test"])).toBe(true);
    expect(isMainAgentTargetCall({ name: "shell.exec", args: { command: "ls -la" } }, scope, ["api.engagement.test"])).toBe(false);
  });

  it("persists phase paused_by_user on setEnabled(false) while preserving unreviewed reports", async () => {
    const targetDir = tempDir();
    const { manager, start, settle, store } = controlledManager(targetDir);
    const run = start("T1", "hacker_tester", scope("S-1", "a.example.test"));
    await settle(run.id, REPORTS.hacker_tester!);
    manager.setEnabled(false);
    expect(store.loadState()?.phase).toBe("paused_by_user");
    expect(manager.get(run.id)?.report).toBeTruthy();
    expect(manager.pendingResults().some((entry) => entry.id === run.id)).toBe(true);
  });

  it("resets child RepeatGuard via loop.reset callback and SessionTools ports", async () => {
    let resetCalls = 0;
    const tools = new SessionTools("s-loop", "hacker", { onPlan: () => undefined, allowedTools: new Set(["loop.reset"]), onLoopReset: () => { resetCalls += 1; } });
    const guard = new RepeatGuard();
    const call = { name: "shell.exec", args: { command: "probe" } };
    guard.record(call, { ok: true, output: "same" });
    guard.record(call, { ok: true, output: "same" });
    expect(guard.record(call, { ok: true, output: "same" })).toBe(3);
    const result = await tools.run({ name: "loop.reset", args: {} });
    expect(result.ok).toBe(true);
    expect(resetCalls).toBe(1);
    guard.forget();
    expect(guard.record(call, { ok: true, output: "same" })).toBe(1);
  });

  it("delivers a real responder child job completion to its child session inbox and marks it read via job.read", async () => {
    const childSessionId = `child-resp-${Date.now()}`;
    const leaseId = jobManager.activateResponderLease(childSessionId);
    try {
      const runDir = tempDir();
      const command = `"${process.execPath}" -e "process.stdout.write('child-responder-ok')"`;
      const started = await runToolCall(
        { name: "shell.exec", args: { command, responder: true, name: "child responder check" } },
        { sessionId: childSessionId, cwd: runDir, signal: new AbortController().signal },
      );
      expect(started.ok).toBe(true);
      let notifications = jobManager.getPendingNotifications(childSessionId);
      for (let i = 0; i < 200 && !notifications.length; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        notifications = jobManager.getPendingNotifications(childSessionId);
      }
      expect(notifications.length).toBeGreaterThan(0);
      const claimed = new Set<string>();
      const delivery = jobManager.claimNextResponderNotification(childSessionId, leaseId);
      expect(delivery).toBeDefined();
      claimed.add(delivery!.id);
      const session = new SessionTools(childSessionId, "hacker", {
        onPlan: () => undefined,
        responder: {
          pendingNotifications: () => jobManager.getPendingNotifications(childSessionId),
          isClaimed: (id) => claimed.has(id),
          markRead: (id) => jobManager.markRead(id, childSessionId),
          releaseClaim: (id) => { claimed.delete(id); },
        },
      });
      const read = await session.run({ name: "job.read", args: { notificationId: delivery!.id, summary: "Child probe wrote child-responder-ok" } });
      expect(read.ok).toBe(true);
      expect(claimed.size).toBe(0);
      expect(jobManager.getPendingNotifications(childSessionId).filter((item) => !item.readAt)).toHaveLength(0);
      expect(jobManager.claimNextResponderNotification(childSessionId, leaseId)).toBeUndefined();
    } finally {
      jobManager.releaseResponderLease(childSessionId, leaseId);
    }
  }, 15000);

  it("exposes active leases, chains, and blind spots through orchestration.status and avoids hardcoded reference path misses", async () => {
    await ensureSupermanSkillMaterialized();
    const gate = new HackerReferenceGate();
    expect(gate.missing(["references/operations.md", "operations.md"])).toEqual(["operations.md"]);
    const path = supermanReferencePath("operations.md")!;
    gate.recordRead(path, true);
    expect(gate.missing(["references/operations.md"])).toEqual([]);

    const targetDir = tempDir();
    const { start, context } = controlledManager(targetDir);
    start("T1", "hacker_tester", scope("S-1", "a.example.test"), { targetScope: { ...scope("S-1", "a.example.test"), accountIds: ["acct-1"], leaseMode: "mutating" } });
    const status = await runSubagentTool({ name: "orchestration.status", args: {} }, context, new AbortController().signal);
    expect(status.ok).toBe(true);
    const payload = JSON.parse(status.output.split("\n").slice(1).join("\n")) as { leases: { accountIds: string[] }[]; unlockedChainCount: number; blindSpotCount: number };
    expect(payload.leases.some((lease) => lease.accountIds.includes("acct-1"))).toBe(true);
    expect(typeof payload.unlockedChainCount).toBe("number");
    expect(typeof payload.blindSpotCount).toBe("number");
  });

  it("keeps developer evidence headers and developer orchestration context unchanged", () => {
    expect(subagentEvidenceHeader([{ mode: "research" }])).toContain("READ-ONLY SUBAGENT EVIDENCE");
    expect(subagentEvidenceHeader([{ mode: "implement" }])).toContain("SUBAGENT RESULT");
    expect(subagentEvidenceHeader([{ mode: "research", role: "hacker_tester" }])).toContain("HACKER SUBAGENT RESULT");
    expect(orchestrationContext(true, undefined, 3)).toContain("Follow the orchestration rules");
    expect(orchestrationContext(true, undefined, 4, { live: 1, capacity: 4 })).toContain("HACKER");
  });
});

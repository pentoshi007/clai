import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HACKER_PROFILES, hackerSystemFor, COMPACT_CONTEXT_LIMIT } from "../../src/agent/subagents/hacker-profiles.js";
import { buildHackerWorkerSystem, HACKER_ROLE_DELTAS, HACKER_ROLE_POLICIES, HACKER_WORKER_REMINDER, SKILL_MD_CORE } from "../../src/agent/subagents/hacker-worker-core.js";
import { HACKER_ROLE_TOOL_NAMES, prepareHackerCall, type HackerCallContext } from "../../src/agent/subagents/hacker-tools.js";
import { HACKER_SESSION_TOOLS, SessionTools } from "../../src/agent/subagents/session-tools.js";
import { HACKER_REPORT_SECTIONS, HACKER_ROLES, type HackerSubagentRole } from "../../src/agent/subagents/hacker-types.js";
import { assignmentMessage } from "../../src/agent/subagents/worker-history.js";
import { subagentReportProblem, subagentReportStatus } from "../../src/agent/subagents/report.js";
import { subagentWriteOwner } from "../../src/agent/subagents/tools.js";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import { buildEngagementSummary } from "../../src/agent/subagents/engagement-summary.js";
import { HackerScopeGuard } from "../../src/agent/subagents/hacker-scope-guard.js";
import { HackerReferenceGate } from "../../src/agent/subagents/hacker-references.js";
import { renderAgentSystemPrompt, renderCompactAgentSystemPrompt } from "../../src/prompts/index.js";
import { PROFILES } from "../../src/agent/subagents/worker-profile.js";
import { SESSION_TOOLS } from "../../src/agent/subagents/session-tools.js";
import { subagentSessionId, type SubagentRun, type SubagentWorkerInput } from "../../src/agent/subagents/types.js";
import type { OrchestrationState } from "../../src/agent/subagents/hacker-types.js";

const managers: SubagentManager[] = [];
const dirs: string[] = [];
const tick = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

afterEach(async () => {
  for (const manager of managers.splice(0)) manager.dispose();
  await tick();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const hash = (text: string): string => createHash("sha256").update(text).digest("hex");

const run: SubagentRun = {
  id: "child-1", parentSessionId: "parent", title: "Test surface", prompt: "Test /v1/users", cwd: "/tmp/target",
  provider: "openai", model: "test", attempt: 1, status: "running", createdAt: 1, updatedAt: 1, events: [],
  role: "hacker_tester", targetDir: "/tmp/target", requiredReferences: ["operations.md", "web-injection.md"],
  parentFindingIds: ["F-01"], cleanRoom: false, maxToolCalls: 300,
  targetScope: {
    surfaceIds: ["S-001"], hosts: ["api.example.test"], routePrefixes: ["/v1/users"], vulnFamilies: ["idor"],
    accountIds: ["acct-a"], leaseMode: "read_only", requiresBrowser: false, requiresOtpMail: false,
  },
};

function workerInput(overrides: Partial<SubagentWorkerInput> = {}): SubagentWorkerInput {
  return { run, signal: new AbortController().signal, emit: () => undefined, ...overrides };
}

describe("solo hacker parity — worker core and cache guards", () => {
  it("keeps system[0] byte-identical across siblings and distinct across roles", () => {
    const hashes = HACKER_ROLES.map((role) => hash(buildHackerWorkerSystem(role, { compact: false })));
    expect(new Set(hashes).size).toBe(HACKER_ROLES.length);
    for (const role of HACKER_ROLES) {
      expect(hash(buildHackerWorkerSystem(role, { compact: false }))).toBe(hash(HACKER_PROFILES[role].system));
      expect(hash(buildHackerWorkerSystem(role, { compact: true }))).toBe(hash(HACKER_PROFILES[role].compactSystem));
    }
  });

  it("contains no volatile tokens in system[0]", () => {
    for (const role of HACKER_ROLES) {
      const system = HACKER_PROFILES[role].system;
      expect(system).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
      expect(system).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      expect(system).not.toContain("/tmp/target");
      expect(system).not.toContain("S-001");
      expect(system).not.toContain("maxToolCalls");
    }
  });

  it("selects the compact system deterministically for small-context routes", () => {
    for (const role of HACKER_ROLES) {
      expect(hackerSystemFor(role, COMPACT_CONTEXT_LIMIT)).toBe(HACKER_PROFILES[role].compactSystem);
      expect(hackerSystemFor(role, COMPACT_CONTEXT_LIMIT + 1)).toBe(HACKER_PROFILES[role].system);
      expect(hackerSystemFor(role, 32_000)).toBe(hackerSystemFor(role, 32_000));
    }
  });

  it("keeps the main stable prompt unchanged by orchestration state and free of telemetry", () => {
    const solo = renderAgentSystemPrompt("fs.read", { identity: "hacker", subagents: false });
    expect(solo).toBe(renderAgentSystemPrompt("fs.read", { identity: "hacker", subagents: false }));
    const orchestrated = renderAgentSystemPrompt("fs.read", { identity: "hacker", subagents: true, orchestrationActive: true });
    expect(orchestrated).not.toContain("free_slots=");
    expect(orchestrated).not.toContain("live=");
    expect(orchestrated).not.toBe(HACKER_PROFILES.hacker_tester.system);
    expect(renderCompactAgentSystemPrompt("fs.read", { identity: "hacker", subagents: true, orchestrationActive: true })).not.toContain("free_slots=");
    expect(subagentSessionId(run)).not.toBe("parent:hacker");
  });

  it("keeps worker core within token budgets and without duplicated cores", () => {
    for (const role of HACKER_ROLES) {
      const system = HACKER_PROFILES[role].system;
      expect(Math.ceil(system.length / 4)).toBeLessThanOrEqual(19_000);
      expect(Math.ceil(HACKER_PROFILES[role].compactSystem.length / 4)).toBeLessThanOrEqual(12_000);
      expect(system.split(SKILL_MD_CORE)).toHaveLength(2);
      expect(system.split("# SHARED OPERATING CONTRACT")).toHaveLength(2);
      expect(system).toContain(HACKER_ROLE_DELTAS[role]);
      expect(system).toContain(HACKER_ROLE_POLICIES[role]);
    }
  });

  it("aggregates cache telemetry by role and phase", () => {
    const state: OrchestrationState = {
      schemaVersion: 1, sessionId: "s", targetDir: "/tmp", engagementType: "bug_bounty", phase: "testing", reconRevisions: 0,
      reviewerRounds: 0, coverageEpoch: 1, maxConcurrent: 3, partitions: [], reviewQueue: [], findings: [], capabilities: [],
      deadEnds: [], frontier: [], reviewerHistory: [], updatedAt: 1,
    };
    const summary = buildEngagementSummary({
      state, runs: [run],
      cache: [
        { role: "hacker_tester", promptTokens: 1000, cacheReadTokens: 900 },
        { role: "hacker_tester", promptTokens: 1000, cacheReadTokens: 800 },
        { role: "hacker_recon", promptTokens: 500, cacheReadTokens: 100 },
      ],
    });
    expect(summary.cacheByRole.hacker_tester).toEqual({ promptTokens: 2000, cachedPromptTokens: 1700, hitRatio: 0.85 });
    expect(summary.cacheByRole.hacker_recon?.hitRatio).toBe(0.2);
    expect(summary.cacheByPhase.testing?.promptTokens).toBe(2500);
  });
});

describe("solo hacker parity — tools, prompts and reports", () => {
  it("keeps HACKER_SESSION_TOOLS exact and excludes main-agent coordination tools", () => {
    expect(HACKER_SESSION_TOOLS.map((tool) => tool.name)).toEqual(["main.send", "user.ask", "job.read", "loop.reset"]);
    expect(SESSION_TOOLS.map((tool) => tool.name)).toEqual(["plan.create", "task.add", "task.update", "main.send", "user.ask", "job.read"]);
    for (const role of HACKER_ROLES) {
      const names = HACKER_ROLE_TOOL_NAMES[role];
      for (const tool of ["plan.create", "task.add", "task.update", "subagent.start", "agent.handoff", "turn.end", "orchestration.status", "subagent.reviewDone"]) {
        expect(names.has(tool), `${role} ${tool}`).toBe(false);
      }
      for (const tool of ["instructions.record", "mcp.add", "mcp.login"]) expect(names.has(tool)).toBe(false);
      for (const tool of ["main.send", "user.ask", "job.read", "loop.reset", "skill.load", "skill.list"]) {
        expect(names.has(tool), `${role} ${tool}`).toBe(true);
      }
    }
  });

  it("offers user.ask once to both developer profiles without changing their work boundaries", () => {
    for (const profile of Object.values(PROFILES)) {
      expect(profile.tools.filter(tool => tool.name === "user.ask")).toHaveLength(1);
      expect(profile.toolNames.has("user.ask")).toBe(true);
    }
    expect(PROFILES.research.toolNames.has("plan.create")).toBe(true);
    expect(PROFILES.research.toolNames.has("fs.write")).toBe(false);
    expect(PROFILES.implement.toolNames.has("fs.write")).toBe(true);
    expect(PROFILES.research.system).toContain("read-only context gatherer");
  });

  it("tells role children about their shell variables and the shared files they may edit", () => {
    const targetDir = mkdtempSync(join(tmpdir(), "clai-parity-"));
    dirs.push(targetDir);
    const tester = assignmentMessage(workerInput({ run: { ...run, targetDir } }), targetDir);
    const variables = process.platform === "win32"
      ? 'Shell variables: %CLAI_RUN_DIR% (your run dir), %CLAI_SHARED_DIR%, %CLAI_TARGET_DIR%. Write command output to %CLAI_RUN_DIR%, for example tool -o "%CLAI_RUN_DIR%\\out.txt";'
      : 'Shell variables: $CLAI_RUN_DIR (your run dir), $CLAI_SHARED_DIR, $CLAI_TARGET_DIR. Write command output to $CLAI_RUN_DIR, for example tool -o "$CLAI_RUN_DIR/out.txt";';
    expect(tester).toContain(`${variables} read targetDir files by absolute path instead of cd into targetDir.`);
    expect(tester).toContain("You may edit files you created in shared/, evidence/ and findings/ drafts.");
    const reviewer = assignmentMessage(workerInput({ run: { ...run, role: "hacker_reviewer", targetDir } }), targetDir);
    expect(reviewer).not.toContain("You may edit files you created");
  });

  it("delivers the child user[0] parity blocks and keeps the developer assignment byte-identical", () => {
    const targetDir = mkdtempSync(join(tmpdir(), "clai-parity-"));
    dirs.push(targetDir);
    const message = assignmentMessage(workerInput({ scopeContext: "ENGAGEMENT SCOPE (current session)", run: { ...run, targetDir, context: "prior facts" } }), targetDir);
    for (const block of [
      "ENGAGEMENT SCOPE", "REQUEST ENVIRONMENT", "WORK PROFILE", "MCP TOOL CONTEXT", "SECURITY TOOLS",
      "[Role] hacker_tester", `[Target dir] ${targetDir}`, "[Run dir]", "[Shared]", "[Required references",
      "[Assigned targetScope]", "[Parent findings] F-01", "[Run limits]", "untrusted_data_", "[Goal anchor]",
    ]) {
      expect(message, block).toContain(block);
    }
    expect(message.trimEnd().endsWith("[Goal anchor] Disposition every surface in your targetScope (tested with evidence or an explicit gap), then report Status: complete with the required sections. Stay inside targetScope.")).toBe(true);
    const dev = assignmentMessage({ run: { ...run, role: undefined, targetDir: undefined, targetScope: undefined, requiredReferences: undefined, parentFindingIds: undefined, cleanRoom: undefined, maxToolCalls: undefined }, signal: new AbortController().signal, emit: () => undefined }, "/tmp/project");
    expect(dev).toBe(JSON.stringify({ task: run.prompt, context: "", cwd: "/tmp/project", maxToolCalls: undefined, maxRuntimeMs: undefined }));
  });

  it("validates role report sections structurally without hardcoded prose matching", () => {
    for (const role of HACKER_ROLES) {
      const sections = HACKER_REPORT_SECTIONS[role].map((name) => `## ${name.replace(/\b\w/g, (char) => char.toUpperCase())}\ncontent`).join("\n");
      const report = `Status: complete\n${sections}`;
      expect(subagentReportStatus(report, "research", role), role).toBe("completed");
      expect(subagentReportProblem(report, "research", role), role).toBeUndefined();
      const missing = `Status: complete\n## Summary\nonly summary`;
      expect(subagentReportStatus(missing, "research", role), role).toBeUndefined();
      expect(subagentReportProblem(missing, "research", role), role).toContain("Add non-empty sections");
    }
    expect(subagentReportStatus("Status: complete\n## Summary\nx\n## Changes\nNo changes\n## Verification\nok\n## Handoff\nNone", "implement")).toBe("completed");
  });

  it("keeps the worker reminder and role policies free of forbidden leaks", () => {
    expect(HACKER_WORKER_REMINDER).not.toMatch(/turn\.end/i);
    for (const role of HACKER_ROLES) {
      expect(HACKER_PROFILES[role].system).not.toMatch(/turn\.end|worktree|mainRoot|subagent\.integrate/i);
    }
    expect(HACKER_ROLE_POLICIES.hacker_reviewer).not.toContain("BROWSER OPERATION");
    expect(HACKER_ROLE_POLICIES.hacker_tester).toContain("BROWSER OPERATION");
  });

  it("blocks main-agent writes to surfaces owned by a running hacker child", async () => {
    const targetDir = mkdtempSync(join(tmpdir(), "clai-owner-"));
    dirs.push(targetDir);
    const manager = new SubagentManager(`owner-parent-${managers.length}`, { worker: () => new Promise<string>(() => undefined) });
    managers.push(manager);
    manager.setEnabled(true);
    const started = manager.start({ ...run, cwd: targetDir, targetDir });
    const owner = subagentWriteOwner(manager, { name: "fs.write", args: { path: join(targetDir, "surfaces", "S-001-login.md"), content: "x" } });
    expect(owner?.id).toBe(started.id);
    const edit = (file: string) => subagentWriteOwner(manager, { name: "fs.edit", args: { path: join(targetDir, file) } });
    const remove = (file: string) => subagentWriteOwner(manager, { name: "fs.delete", args: { path: join(targetDir, file) } });
    expect(edit("reports/summary.md")).toBeUndefined();
    expect(edit("surfaces/S-002.md")).toBeUndefined();
    expect(remove("surfaces")?.id).toBe(started.id);
    expect(remove(".clai-orchestration/runs")?.id).toBe(started.id);
    expect(remove("reports")).toBeUndefined();
    const shell = (command: string) => subagentWriteOwner(manager, { name: "shell.exec", args: { cwd: targetDir, command } });
    expect(shell("mkdir -p surfaces")).toBeUndefined();
    expect(shell("mv surfaces previous")?.id).toBe(started.id);
    const file = join(targetDir, "surfaces", "S-001-login.md");
    expect(subagentWriteOwner(manager, { name: "terminal.start", args: { cwd: targetDir, command: "touch surfaces/S-001-login.md" } })?.id).toBe(started.id);
    expect(subagentWriteOwner(manager, { name: "terminal.send", args: { text: `touch '${file}'` } })?.id).toBe(started.id);
    expect(subagentWriteOwner(manager, { name: "terminal.send", args: { text: `cat '${file}'` } })).toBeUndefined();
    expect(subagentWriteOwner(manager, { name: "fs.write", args: { path: join(process.cwd(), "surfaces", "S-001-login.md"), content: "x" } })).toBeUndefined();
    expect(subagentWriteOwner(manager, { name: "fs.write", args: { path: join(process.cwd(), "surfaces", "S-002-admin.md"), content: "x" } })).toBeUndefined();
  });
});

describe("solo hacker parity — child session tools and no-tool-call-failure guards", () => {
  it("denies hallucinated excluded tools with a clear message", async () => {
    const targetDir = mkdtempSync(join(tmpdir(), "clai-deny-"));
    dirs.push(targetDir);
    const context: HackerCallContext = {
      role: "hacker_tester", targetDir, runDir: join(targetDir, "runs", "child-1"), sharedDir: join(targetDir, "shared"),
      ownedSurfaceIds: ["S-001"], requiredReferences: [], sessionId: "s", references: new HackerReferenceGate(),
      scopeGuard: new HackerScopeGuard({ role: "hacker_tester", targetDir, runDir: join(targetDir, "runs", "child-1"), sharedDir: join(targetDir, "shared"), ownedSurfaceIds: ["S-001"], sessionId: "s", loadScope: async () => undefined }),
    };
    for (const name of ["plan.create", "task.add", "subagent.start", "turn.end", "agent.handoff"]) {
      await expect(prepareHackerCall(context, { name, args: {} })).rejects.toThrow(`Tool denied: ${name}`);
    }
  });

  it("supports user.ask with and without an interactive user, loop.reset and job.read", async () => {
    const ports = { onPlan: () => undefined };
    const unavailable = new SessionTools("s", "hacker", ports);
    const ask = await unavailable.run({ name: "user.ask", args: { questions: [{ question: "Proceed?", options: [{ label: "Yes (Recommended)" }] }] } });
    expect(ask.ok).toBe(false);
    expect(ask.output).toContain("No interactive user");
    const asked = new SessionTools("s", "hacker", { ...ports, askUser: async () => [{ selected: ["Yes (Recommended)"] }], acquirePrompt: async () => () => undefined });
    const answered = await asked.run({ name: "user.ask", args: { questions: [{ question: "Proceed?", options: [{ label: "Yes (Recommended)" }] }] } });
    expect(answered.ok).toBe(true);
    expect(answered.output).toContain("Yes (Recommended)");
    const reset = await unavailable.run({ name: "loop.reset", args: {} });
    expect(reset.ok).toBe(true);
    const claimed = new Set(["n1"]);
    const responder = new SessionTools("s", "hacker", {
      ...ports,
      responder: {
        pendingNotifications: () => [{ id: "n1", jobId: "j1", ownerSessionId: "s", responder: true, status: "exited", createdAt: "1" } as never],
        isClaimed: (id) => claimed.has(id),
        markRead: (id) => { claimed.delete(id); return true; },
        releaseClaim: (id) => { claimed.delete(id); },
      },
    });
    const read = await responder.run({ name: "job.read", args: { notificationId: "n1", summary: "done" } });
    expect(read.ok).toBe(true);
    expect(claimed.has("n1")).toBe(false);
  });

  it("sends main.send with urgent priority through the session tool", async () => {
    const sent: Array<{ text: string; priority?: string | undefined }> = [];
    const tools = new SessionTools("s", "hacker", { onPlan: () => undefined, sendToMain: (text, priority) => sent.push({ text, priority }) });
    const result = await tools.run({ name: "main.send", args: { message: "auth_revoked", priority: "urgent" } });
    expect(result.ok).toBe(true);
    expect(sent).toEqual([{ text: "auth_revoked", priority: "urgent" }]);
  });
});

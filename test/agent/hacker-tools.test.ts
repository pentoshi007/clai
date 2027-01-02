import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeHackerCall, formatHackerOutput, HACKER_ROLE_TOOL_NAMES, prepareHackerCall, type HackerCallContext } from "../../src/agent/subagents/hacker-tools.js";
import { HackerScopeGuard } from "../../src/agent/subagents/hacker-scope-guard.js";
import { HackerReferenceGate, supermanReferencePath } from "../../src/agent/subagents/hacker-references.js";
import { HACKER_ROLES, type HackerSubagentRole } from "../../src/agent/subagents/hacker-types.js";
import { actionFromUrl, EngagementPolicyEngine } from "../../src/safety/engagement-policy.js";
import type { EngagementScope } from "../../src/store/scope.js";
import type { ToolCall, ToolResult } from "../../src/types.js";

const dirs: string[] = [];

function context(role: HackerSubagentRole, overrides: Partial<HackerCallContext> = {}): HackerCallContext {
  const targetDir = mkdtempSync(join(tmpdir(), "clai-htools-"));
  dirs.push(targetDir);
  const runDir = join(targetDir, ".clai-orchestration", "runs", "child-1");
  const sharedDir = join(targetDir, "shared");
  mkdirSync(runDir, { recursive: true });
  mkdirSync(sharedDir, { recursive: true });
  return {
    role, targetDir, runDir, sharedDir, ownedSurfaceIds: ["S-001"], parentFindingIds: ["F-01"],
    requiredReferences: ["operations.md"], sessionId: "sess-1",
    references: new HackerReferenceGate(),
    scopeGuard: new HackerScopeGuard({ role, targetDir, runDir, sharedDir, ownedSurfaceIds: ["S-001"], parentFindingIds: ["F-01"], sessionId: "sess-1", loadScope: async () => undefined }),
    ...overrides,
  };
}

const ok = (output = "ok"): ToolResult => ({ ok: true, output });
const execute = vi.fn(async () => ok());

afterEach(() => {
  execute.mockClear();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("hacker role tool sets", () => {
  it("gives offensive roles terminal, creds, MCP and session tools", () => {
    for (const role of ["hacker_recon", "hacker_tester", "hacker_validator"] as const) {
      const names = HACKER_ROLE_TOOL_NAMES[role];
      for (const tool of ["terminal.start", "terminal.send", "creds.list", "creds.get", "mcp.call", "mcp.list", "rea.manage", "web.fetch", "shell.exec", "fs.write", "main.send", "user.ask", "job.read", "loop.reset"]) {
        expect(names.has(tool), `${role} ${tool}`).toBe(true);
      }
    }
  });

  it("restricts reviewer and reporter tool sets", () => {
    const reviewer = HACKER_ROLE_TOOL_NAMES.hacker_reviewer;
    expect(reviewer.has("web.fetch")).toBe(true);
    expect(reviewer.has("terminal.start")).toBe(false);
    expect(reviewer.has("creds.get")).toBe(false);
    expect(reviewer.has("mcp.call")).toBe(false);
    const reporter = HACKER_ROLE_TOOL_NAMES.hacker_reporter;
    expect(reporter.has("fs.write")).toBe(true);
    expect(reporter.has("shell.exec")).toBe(true);
    expect(reporter.has("web.fetch")).toBe(false);
    expect(reporter.has("terminal.start")).toBe(false);
    expect(reporter.has("mcp.call")).toBe(false);
  });

  it("never exposes main-agent coordination or turn.end tools to any hacker role", () => {
    for (const role of HACKER_ROLES) {
      const names = HACKER_ROLE_TOOL_NAMES[role];
      for (const tool of ["plan.create", "plan.update", "plan.clear", "task.add", "task.update", "task.move", "subagent.start", "subagent.integrate", "agent.handoff", "turn.end", "orchestration.status", "subagent.reviewDone"]) {
        expect(names.has(tool), `${role} ${tool}`).toBe(false);
      }
    }
  });
});

describe("hacker tool preparation and execution", () => {
  it("defaults output to the run directory without losing explicit project inputs", async () => {
    const ctx = context("hacker_tester");
    const read = await prepareHackerCall(ctx, { name: "fs.read", args: { path: "surfaces/S-001.md" } });
    expect(read.args.path).toBe(join(ctx.targetDir, "surfaces", "S-001.md"));
    const shell = await prepareHackerCall(ctx, { name: "shell.exec", args: { command: "curl https://api.example.test", timeoutMs: 5_000_000 } });
    expect(shell.args.cwd).toBe(ctx.runDir);
    const terminal = await prepareHackerCall(ctx, { name: "terminal.start", args: { command: "pwd" } });
    expect(terminal.args.cwd).toBe(ctx.runDir);
    const write = await prepareHackerCall(ctx, { name: "fs.write", args: { path: "scripts/one.txt", content: "1" } });
    expect(write.args.path).toBe(join(ctx.runDir, "scripts", "one.txt"));
    for (const command of ["mkdir -p notes evidence scripts", "cd notes && cat a b | sort > merged"]) {
      const local = await prepareHackerCall(ctx, { name: "shell.exec", args: { command } });
      await expect(ctx.scopeGuard.authorize(local)).resolves.toBeTypeOf("function");
    }
    expect(shell.args.timeoutMs).toBe(1_800_000);
    await expect(prepareHackerCall(ctx, { name: "plan.create", args: {} })).rejects.toThrow(/Tool denied: plan.create/);
    await expect(prepareHackerCall(ctx, { name: "turn.end", args: {} })).rejects.toThrow(/Tool denied: turn.end/);
  });

  it("gives shell.exec the run variables and keeps files the child created editable", async () => {
    const ctx = context("hacker_tester", { requiredReferences: [], authorize: async () => true });
    const run = vi.fn(async (call: ToolCall) => {
      if (call.name === "fs.write") writeFileSync(String(call.args.path), String(call.args.content));
      return ok("done");
    });
    await executeHackerCall(ctx, { name: "shell.exec", args: { command: "echo hi", cwd: ctx.runDir } }, run, {});
    expect(run).toHaveBeenLastCalledWith(expect.anything(), { env: { CLAI_RUN_DIR: ctx.runDir, CLAI_SHARED_DIR: ctx.sharedDir, CLAI_TARGET_DIR: ctx.targetDir } });
    const notes = join(ctx.sharedDir, "notes.md");
    await executeHackerCall(ctx, { name: "fs.write", args: { path: notes, content: "one" } }, run, {});
    expect(run).toHaveBeenLastCalledWith(expect.anything(), {});
    await expect(executeHackerCall(ctx, { name: "fs.write", args: { path: notes, content: "two" } }, run, {})).resolves.toMatchObject({ ok: true });
  });

  it("appends the engagement wait to the tool result", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00Z") });
    try {
      const engine = new EngagementPolicyEngine();
      const scope: EngagementScope = { authorizedTargets: ["api.example.test"], maxConcurrency: 1 };
      const base = context("hacker_tester", { requiredReferences: [], authorize: async () => true });
      const scopeGuard = new HackerScopeGuard({
        role: "hacker_tester", targetDir: base.targetDir, runDir: base.runDir, sharedDir: base.sharedDir,
        ownedSurfaceIds: ["S-001"], sessionId: "sess-1", loadScope: async () => scope, engine,
      });
      const held = engine.acquire(scope, actionFromUrl({ url: "https://api.example.test/" }));
      const probe: ToolCall = { name: "shell.exec", args: { command: "curl https://api.example.test/v1/users" } };
      const pending = executeHackerCall({ ...base, scopeGuard }, probe, async () => ok("done"), { signal: new AbortController().signal });
      await vi.advanceTimersByTimeAsync(1500);
      held.release();
      const result = await pending;
      expect(result.output).toBe("done\n\nWaited 1.5 s for the engagement concurrency limit (1 at once).");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reminds about unread required references without blocking the probe", async () => {
    const ctx = context("hacker_tester");
    const probe: ToolCall = { name: "web.fetch", args: { url: "https://api.example.test/" } };
    const first = await executeHackerCall(ctx, probe, execute, {});
    expect(first.ok).toBe(true);
    expect(first.output).toContain("[Reference reminder]");
    expect(first.output).toContain("operations.md");
    expect(execute).toHaveBeenCalledTimes(1);
    const referencePath = supermanReferencePath("operations.md")!;
    await executeHackerCall(ctx, { name: "fs.read", args: { path: referencePath } }, async () => ok("# hasMore=false"), {});
    const second = await executeHackerCall(ctx, probe, execute, {});
    expect(second.output).not.toContain("[Reference reminder]");
  });

  it("does not count a clipped reference read as complete", async () => {
    const ctx = context("hacker_tester");
    const referencePath = supermanReferencePath("operations.md")!;
    await executeHackerCall(ctx, { name: "fs.read", args: { path: referencePath } }, async () => ok("# hasMore=true next={}"), {});
    const result = await executeHackerCall(ctx, { name: "web.fetch", args: { url: "https://api.example.test/" } }, execute, {});
    expect(result.output).toContain("[Reference reminder]");
  });

  it("requires authorization for pentest tools and creds.get", async () => {
    const authorize = vi.fn(async () => false);
    const ctx = context("hacker_tester", { authorize, references: new HackerReferenceGate(["operations.md"]) });
    await expect(executeHackerCall(ctx, { name: "shell.exec", args: { command: "sqlmap -u https://api.example.test/?id=1" } }, execute, {})).rejects.toThrow(/Denied by the session permission policy/);
    expect(authorize).toHaveBeenCalled();
    const signal = new AbortController().signal;
    const request = { name: "creds.get", args: { id: "c1" } };
    await expect(executeHackerCall(ctx, request, execute, { signal })).rejects.toThrow(/Denied by the session permission policy/);
    expect(authorize).toHaveBeenLastCalledWith(request, expect.anything(), { signal });
    const allowed = context("hacker_tester", { authorize: async () => true, references: new HackerReferenceGate(["operations.md"]) });
    await expect(executeHackerCall(allowed, { name: "creds.get", args: { id: "c1" } }, execute, {})).resolves.toMatchObject({ ok: true });
  });

  it("records mutations and formats large reference reads without the 12k bound", async () => {
    const onMutation = vi.fn();
    const ctx = context("hacker_tester", { onMutation, authorize: async () => true });
    await executeHackerCall(ctx, { name: "fs.write", args: { path: join(ctx.runDir, "notes.md"), content: "x" } }, execute, {});
    expect(onMutation).toHaveBeenCalledWith(join(ctx.runDir, "notes.md"));
    const big = "y".repeat(30_000);
    const formatted = formatHackerOutput("fs.read", ok(big), 100_000);
    expect(formatted.output.length).toBeGreaterThan(29_000);
    const bounded = formatHackerOutput("shell.exec", ok(big), 20_000);
    expect(bounded.output.length).toBeLessThanOrEqual(20_000);
  });
});

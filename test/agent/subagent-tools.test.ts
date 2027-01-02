import { afterAll, describe, expect, it, vi } from "vitest";
import { createSubagentProject } from "../helpers/subagent-project.js";
import { runSubagentTool, orchestrationContext, sharedTreeGitRefusal } from "../../src/agent/subagents/tools.js";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import type { SubagentRun } from "../../src/agent/subagents/types.js";
import { runSingleTool } from "../../src/agent/turn/tool-execution/single-tool.js";
import type { SingleToolDeps } from "../../src/agent/turn/tool-execution/deps.js";
import { createSessionPolicy } from "../../src/agent/session-policy.js";
import { runToolCall } from "../../src/tools/registry.js";
import { getToolDefinitions, getCompactToolDefinitions } from "../../src/tools/definitions.js";
import { SUBAGENT_TOOL_NAMES } from "../../src/tools/definitions/subagents.js";
import { createToolRouting } from "../../src/agent/turn/tool-routing.js";
import { composeTurnMessages } from "../../src/agent/turn/setup/turn-messages.js";
import { buildTurnHistory } from "../../src/agent/tool-call-parser.js";
import type { ChatMessage, ToolCall } from "../../src/types.js";

const project = createSubagentProject();
afterAll(project.dispose);

const run: SubagentRun = {
  id: "child-1", parentSessionId: "parent", title: "Inspect routes", prompt: "Find relevant routes",
  cwd: project.cwd, provider: "openai", model: "gpt-4.1", attempt: 1,
  status: "completed", createdAt: 1, updatedAt: 2, report: "src/routes.ts:12 validates ownership",
  events: [1, 2, 3, 4].map((sequence) => ({ sequence, kind: "assistant", text: `message ${sequence}`, timestamp: sequence })),
};

function fixture(enabled = true) {
  const manager = {
    enabled, start: vi.fn(() => run), list: vi.fn(() => [run]), get: vi.fn(() => run),
    stop: vi.fn(), restart: vi.fn(() => run), wait: vi.fn(async () => run),
    waitAny: vi.fn<() => Promise<SubagentRun | undefined>>(async () => run), acknowledgeResult: vi.fn(),
  };
  const context = { manager: manager as unknown as SubagentManager, provider: "openai" as const, model: "gpt-4.1", cwd: project.cwd };
  return { manager, context, signal: new AbortController().signal };
}

function data(output: string): Record<string, any> {
  return JSON.parse(output.slice(output.indexOf("\n") + 1));
}

it.each(["subagent.read", "subagent.list"])("keeps %s available for recovery while delegation is disabled", async (name) => {
  const { context, signal } = fixture(false);
  const result = await runSubagentTool({ name, args: { id: run.id, view: "report" } }, context, signal);
  expect(result.ok).toBe(true);
});

it("reports a missing stored summary without substituting interrupted activity", async () => {
  const { context, signal } = fixture();
  const result = await runSubagentTool({ name: "subagent.read", args: { id: run.id, view: "summary" } }, context, signal);
  expect(data(result.output).report).toBe("No stored summary is recoverable.");
  expect(result.output).not.toContain("message 4");
});

describe("parent subagent tool boundary", () => {
  it.each(SUBAGENT_TOOL_NAMES.filter((name) => name !== "subagent.read" && name !== "subagent.list"))("rejects %s when orchestration is disabled", async (name) => {
    const { manager, context, signal } = fixture(false);
    const result = await runSubagentTool({ name, args: { id: run.id, title: run.title, prompt: run.prompt } }, context, signal);
    expect(result.ok).toBe(false);
    expect(result.output).toContain("ORCHESTRATION: OFF");
    for (const method of [manager.start, manager.list, manager.get, manager.stop, manager.restart, manager.wait]) expect(method).not.toHaveBeenCalled();
  });

  it("starts with the parent route and root, not model-provided overrides", async () => {
    const { manager, context, signal } = fixture();
    const result = await runSubagentTool({ name: "subagent.start", args: { title: run.title, prompt: run.prompt, cwd: "/", model: "other" } }, context, signal);
    expect(result.ok).toBe(true);
    expect(manager.start).toHaveBeenCalledWith({ title: run.title, prompt: run.prompt, context: undefined, cwd: project.cwd, provider: "openai", model: "gpt-4.1" });
  });

  it("passes worktree isolation to implementation starts and refuses isolation elsewhere", async () => {
    const { manager, context, signal } = fixture();
    const implement = { title: run.title, prompt: run.prompt, mode: "implement", scope: ["src"] };
    expect((await runSubagentTool({ name: "subagent.start", args: { ...implement, isolation: "worktree" } }, context, signal)).ok).toBe(true);
    expect(manager.start).toHaveBeenLastCalledWith(expect.objectContaining({ mode: "implement", isolation: "worktree" }));
    expect((await runSubagentTool({ name: "subagent.start", args: { ...implement, isolation: "shared" } }, context, signal)).ok).toBe(true);
    expect(manager.start).toHaveBeenLastCalledWith(expect.not.objectContaining({ isolation: expect.anything() }));
    const invalid = await runSubagentTool({ name: "subagent.start", args: { ...implement, isolation: "copy" } }, context, signal);
    expect(invalid).toMatchObject({ ok: false, output: expect.stringContaining('isolation must be "shared" or "worktree".') });
    const research = await runSubagentTool({ name: "subagent.start", args: { title: run.title, prompt: run.prompt, isolation: "worktree" } }, context, signal);
    expect(research).toMatchObject({ ok: false, output: expect.stringContaining("isolation applies only to mode=implement.") });
    expect(manager.start).toHaveBeenCalledTimes(2);
  });

  it("returns the running child with a note when the same assignment starts twice", async () => {
    const manager = new SubagentManager("parent", { worker: () => new Promise<string>(() => undefined) });
    manager.setEnabled(true);
    const context = { manager, provider: "openai" as const, model: "gpt-4.1", cwd: project.cwd };
    const signal = new AbortController().signal;
    const args = { title: "Inspect routes", prompt: "Find relevant routes" };
    try {
      const first = data((await runSubagentTool({ name: "subagent.start", args }, context, signal)).output);
      const again = data((await runSubagentTool({ name: "subagent.start", args: { ...args, title: "Routes again" } }, context, signal)).output);
      expect(first).toMatchObject({ status: "running" });
      expect(first).not.toHaveProperty("note");
      expect(again).toMatchObject({
        id: first.id, title: "Inspect routes", status: "running",
        note: `Already running as ${first.id} ("Inspect routes"). Its result arrives automatically; use subagent.send to change its instructions.`,
      });
      expect(manager.list()).toHaveLength(1);
    } finally {
      manager.dispose();
    }
  });

  it("defaults to three recent conversation events and reads reports separately", async () => {
    const { context, signal } = fixture();
    const tail = await runSubagentTool({ name: "subagent.read", args: { id: run.id } }, context, signal);
    expect(data(tail.output).events.map((event: { sequence: number }) => event.sequence)).toEqual([2, 3, 4]);
    expect(data(tail.output).report).toBeUndefined();
    const report = await runSubagentTool({ name: "subagent.read", args: { id: run.id, view: "report" } }, context, signal);
    expect(data(report.output).report).toBe(run.report);
  });

  it("exposes partial status and recovery with reports instead of promoting them to completed", async () => {
    const { manager, context, signal } = fixture();
    const partial: SubagentRun = { ...run, status: "partial", recovery: "exact", report: "Status: partial\nPrior evidence and coverage gaps" };
    manager.get.mockReturnValue(partial);
    manager.wait.mockResolvedValue(partial);
    const report = await runSubagentTool({ name: "subagent.read", args: { id: run.id, view: "report" } }, context, signal);
    expect(data(report.output)).toMatchObject({ status: "partial", recovery: "exact", reportAvailable: true, report: partial.report });
    const waited = await runSubagentTool({ name: "subagent.wait", args: { id: run.id } }, context, signal);
    expect(data(waited.output)).toMatchObject({ status: "partial", recovery: "exact", reportAvailable: true });
    expect(data(waited.output).report).toBe(partial.report);
    expect(manager.wait).toHaveBeenCalledWith(run.id, undefined, signal);
    expect(manager.acknowledgeResult).not.toHaveBeenCalled();
    expect(waited.subagentReceipt).toEqual({ id: run.id, attempt: run.attempt, offset: 0, length: partial.report!.length });
  });

  it("joins the first available child without requiring an ID or a deadline", async () => {
    const { manager, context, signal } = fixture();
    const result = await runSubagentTool({ name: "subagent.wait", args: {} }, context, signal);
    expect(result.ok).toBe(true);
    expect(data(result.output)).toMatchObject({ id: run.id, report: run.report });
    expect(manager.waitAny).toHaveBeenCalledWith(undefined, undefined, signal);
    expect(manager.acknowledgeResult).not.toHaveBeenCalled();
    expect(result.subagentReceipt).toEqual({ id: run.id, attempt: run.attempt, offset: 0, length: run.report!.length });
    manager.waitAny.mockResolvedValue(undefined);
    expect(data((await runSubagentTool({ name: "subagent.wait", args: {} }, context, signal)).output).status).toBe("idle");
  });

  it("accepts explicit long joins without turning them into cancellation", async () => {
    const { manager, context, signal } = fixture();
    const result = await runSubagentTool({ name: "subagent.wait", args: { id: run.id, timeoutMs: 120000 } }, context, signal);
    expect(result.ok).toBe(true);
    expect(manager.wait).toHaveBeenCalledWith(run.id, 120000, signal);
    expect(manager.stop).not.toHaveBeenCalled();
  });

  it("does not acknowledge a timeout snapshot if the child settles before tool continuation", async () => {
    const { manager, context, signal } = fixture();
    manager.wait.mockImplementation(async () => ({ ...run, status: "running", report: undefined }));
    const result = await runSubagentTool({ name: "subagent.wait", args: { id: run.id, timeoutMs: 1 } }, context, signal);
    expect(data(result.output)).toMatchObject({ status: "running", timedOut: true, timeoutMs: 10_000 });
    expect(manager.wait).toHaveBeenCalledWith(run.id, 10_000, signal);
    expect(manager.acknowledgeResult).not.toHaveBeenCalled();
  });

  it("waits for a selected group without polling or losing its receipt", async () => {
    const { manager, context, signal } = fixture();
    const ids = [run.id, "next-child"];
    manager.get.mockReturnValueOnce(run).mockReturnValueOnce({ ...run, id: ids[1]!, title: "Verify labels" });
    const result = await runSubagentTool({ name: "subagent.wait", args: { ids } }, context, signal);
    expect(data(result.output).waitedFor).toEqual([{ id: run.id, title: run.title }, { id: ids[1], title: "Verify labels" }]);
    expect(manager.waitAny).toHaveBeenCalledWith(ids, undefined, signal);
    expect(result.subagentReceipt).toMatchObject({ id: run.id, attempt: run.attempt });
    for (const args of [{ ids: [] }, { ids: [run.id, run.id] }, { ids, id: run.id }, { ids: [1] }, { timeoutMs: 3_600_001 }]) {
      expect((await runSubagentTool({ name: "subagent.wait", args }, context, signal)).ok).toBe(false);
    }
    expect(manager.waitAny).toHaveBeenCalledOnce();
  });

  it("identifies the child even when steering interrupts a wait", async () => {
    const { context, signal } = fixture();
    const steering = { pending: () => true, claim: () => undefined, subscribe: () => () => undefined };
    const result = await runSubagentTool({ name: "subagent.wait", args: { id: run.id } }, { ...context, steering }, signal);
    expect(data(result.output)).toMatchObject({ status: "interrupted", waitedFor: [{ id: run.id, title: run.title }] });
  });

  it("shows the queued message without disclosing private context or returning stale evidence", async () => {
    const { manager, context, signal } = fixture();
    const message = "Retry the calendar lookup";
    const queued = { ...run, queuedAt: 123, inbox: [{ id: "m1", from: "main" as const, text: message, timestamp: 122 }] };
    Object.assign(manager, { send: () => queued });
    const sent = await runSubagentTool({ name: "subagent.send", args: { id: run.id, message, context: "private details" } }, context, signal);
    expect(data(sent.output)).toMatchObject({ messageId: "m1", sentMessage: message, delivery: expect.stringContaining("queued"), nextAttempt: 2 });
    expect(sent.output).not.toContain("private details");
    manager.wait.mockResolvedValue(queued);
    const timed = await runSubagentTool({ name: "subagent.wait", args: { id: run.id, timeoutMs: 10000 } }, context, signal);
    expect(timed.subagentReceipt).toBeUndefined();
    expect(data(timed.output)).toMatchObject({ queuedAt: 123, timedOut: true });
    expect(data(timed.output).report).toBeUndefined();
  });

  it("preserves a ready result if cancellation wins before join continuation", async () => {
    const { manager, context } = fixture();
    const controller = new AbortController();
    const waiting = runSubagentTool({ name: "subagent.wait", args: {} }, context, controller.signal);
    controller.abort();
    expect(await waiting).toMatchObject({ ok: false, exitCode: 130 });
    expect(manager.acknowledgeResult).not.toHaveBeenCalled();
  });

  it.each([0, -1, 0.5, 2147483648, "1000"])("rejects invalid wait timeout %s", async (timeoutMs) => {
    const { manager, context, signal } = fixture();
    expect((await runSubagentTool({ name: "subagent.wait", args: { timeoutMs } }, context, signal)).ok).toBe(false);
    expect(manager.waitAny).not.toHaveBeenCalled();
  });

  it("caps tail output even after its character budget is exhausted", async () => {
    const { manager, context, signal } = fixture();
    manager.get.mockReturnValue({ ...run, events: run.events.map((event) => ({ ...event, text: "x".repeat(13000) })) });
    const result = await runSubagentTool({ name: "subagent.read", args: { id: run.id, limit: 4 } }, context, signal);
    expect(data(result.output).events.reduce((n: number, event: { text: string }) => n + event.text.length, 0)).toBe(12000);
  });

  it("delivers a compact change summary and pages the patch only on demand", async () => {
    const { manager, context, signal } = fixture();
    const patch = "large diff\n".repeat(1400);
    const implementation: SubagentRun = { ...run, mode: "implement", integration: { status: "held", files: [{ path: "a.ts", change: "modified" }], patch } };
    manager.get.mockReturnValue(implementation);
    manager.wait.mockResolvedValue(implementation);
    const joined = await runSubagentTool({ name: "subagent.wait", args: { id: run.id } }, context, signal);
    expect(joined.output).not.toContain("large diff");
    expect(data(joined.output).integration).toMatchObject({ status: "held", fileCount: 1 });
    const page = async (offset: number) => data((await runSubagentTool({ name: "subagent.read", args: { id: run.id, attempt: 1, view: "changes", offset } }, context, signal)).output);
    const first = await page(0);
    const last = await page(first.nextOffset);
    expect(first.changes + last.changes).toBe(`modified: a.ts\n${patch}`);
    expect(last.nextOffset).toBeUndefined();
  });

  it("tells the parent which files a partly merged held result already merged", async () => {
    const { manager, context, signal } = fixture();
    const files = [{ path: "src/a.ts", change: "modified" as const }, { path: "docs/b.md", change: "added" as const }];
    const partial: SubagentRun = { ...run, mode: "implement", integration: { status: "held", files, strays: ["docs/b.md"] } };
    const fullyHeld: SubagentRun = { ...run, mode: "implement", integration: { status: "held", files } };
    const note = async (value: SubagentRun) => {
      manager.wait.mockResolvedValue(value);
      return data((await runSubagentTool({ name: "subagent.wait", args: { id: run.id } }, context, signal)).output).integration.note;
    };
    expect(await note(partial)).toBe("Merged 1 files in scope. Held 1 outside scope. Review them, then apply or discard the held files.");
    expect(await note(fullyHeld)).toBe("Not merged. Review before continuing, applying or discarding.");
  });

  it("paginates long reports without losing the remaining evidence", async () => {
    const { manager, context, signal } = fixture();
    const report = "A".repeat(24000) + "Decisive evidence at src/worker.ts:42";
    manager.get.mockReturnValue({ ...run, report });
    const first = data((await runSubagentTool({ name: "subagent.read", args: { id: run.id, view: "report" } }, context, signal)).output);
    expect(first).toMatchObject({ reportLength: report.length, reportOffset: 0, nextOffset: 24000 });
    expect(first.report).toHaveLength(24000);
    const last = data((await runSubagentTool({ name: "subagent.read", args: { id: run.id, view: "report", offset: first.nextOffset } }, context, signal)).output);
    expect(last.nextOffset).toBeUndefined();
    expect(first.report + last.report).toBe(report);
  });

  it("reads delivered report pages from their original attempt after restart", async () => {
    const report = "A".repeat(24000) + "Original final evidence";
    const manager = new SubagentManager("pagination", { worker: async ({ run }) => run.attempt === 1 ? report : "Different follow-up report" });
    const context = { manager, provider: "openai" as const, model: "test", cwd: project.cwd };
    const signal = new AbortController().signal;
    try {
      manager.setEnabled(true);
      const child = manager.start({ ...run, prompt: "Inspect original evidence" });
      await manager.wait(child.id);
      manager.restart(child.id);
      const first = data((await runSubagentTool({ name: "subagent.wait", args: {} }, context, signal)).output);
      expect(first).toMatchObject({ attempt: 1, nextOffset: 24000 });
      await manager.wait(child.id);
      const last = data((await runSubagentTool({ name: "subagent.read", args: { id: child.id, attempt: first.attempt, view: "report", offset: first.nextOffset } }, context, signal)).output);
      expect(first.report + last.report).toBe(report);
      expect(last.attempt).toBe(1);
      expect(manager.pendingResults().map((run) => run.attempt)).toEqual([1, 2]);
    } finally {
      manager.dispose();
    }
  });

  it.each([-1, 0.5, "0", Number.MAX_SAFE_INTEGER])("rejects invalid report offsets %s", async (offset) => {
    const { context, signal } = fixture();
    expect((await runSubagentTool({ name: "subagent.read", args: { id: run.id, view: "report", offset } }, context, signal)).ok).toBe(false);
  });

  it.each([0, -1, 1.5, 21, "3"])("rejects invalid read limit %s", async (limit) => {
    const { context, signal } = fixture();
    expect((await runSubagentTool({ name: "subagent.read", args: { id: run.id, limit } }, context, signal)).ok).toBe(false);
  });

  it("does not dispatch registry calls outside the parent boundary and rejects retired batching", async () => {
    for (const name of SUBAGENT_TOOL_NAMES) {
      expect((await runToolCall({ name, args: { id: run.id, title: run.title, prompt: run.prompt } })).ok).toBe(false);
    }
    await expect(
      runToolCall({ name: "tool.batch", args: { calls: [{ name: "subagent.start", args: { title: run.title, prompt: run.prompt } }] } }, { confirmed: true }),
    ).rejects.toThrow("Emit the calls directly");
  });

  it("enforces the gate in the real single-tool dispatch before privileged execution", async () => {
    const session = createSessionPolicy("parent");
    const deps = {
      session, provider: () => "openai", model: () => "gpt-4.1",
      alreadyPrintedIds: new Set(), writeToolCall: vi.fn(), emit: vi.fn(), writeToolOutput: vi.fn(), emitToolResult: vi.fn(),
    } as unknown as SingleToolDeps;
    const result = await runSingleTool(deps, { name: "subagent.start", args: { title: run.title, prompt: run.prompt } }, "call-1", new AbortController().signal);
    expect(result.ok).toBe(false);
    expect(result.contextOutput).toContain("ORCHESTRATION: OFF");
    expect(deps.emitToolResult).toHaveBeenCalledOnce();
  });
});

describe("orchestration cache prefix", () => {
  it.each([true, false])("keeps the enabled parent prefix when child strategy and budgets change (native=%s)", native => {
    const compactPromptModes = new Map<string, boolean>();
    const route = ["openai", "gpt-4.1"] as const;
    let history: ChatMessage[] | undefined;
    let previous: ChatMessage[] | undefined;
    let schemas: string | undefined;
    for (const strategy of ["peer", "tiered", "peer"] as const) {
      const compact = strategy === "tiered";
      const routing = createToolRouting({ mode: "agent", toolCalling: native ? "native" : "text", subagents: true,
        mcpPresent: false, compactPromptModes, useCompactSystemPrompt: () => compact });
      const context = orchestrationContext(true, { strategy, setting: strategy, reason: "override",
        route: { provider: "openai", model: compact ? "worker-b" : "worker-a" } });
      const { messages } = composeTurnMessages({
        prompt: "continue", displayPrompt: undefined, images: undefined,
        history, mode: "agent", systemSections: [context], selectedSkillNames: [],
        nativeToolsActive: native, inputTokenBudget: undefined, stableSystemContent: () => routing.buildStableSystemContent(native, ...route),
        instructionsBlock: undefined, skillsBlock: undefined, plan: undefined, planApproved: false,
      });
      const tools = routing.selectToolDefs(native, compact, ...route);
      expect(messages[0]?.content).not.toMatch(/worker-[ab]/);
      expect(messages[0]?.content).toContain("subagent.");
      expect(messages.filter(message => message.content.includes("ORCHESTRATION:")).at(-1)?.content).toContain(context);
      if (native) expect(tools?.map(tool => tool.name)).toContain("subagent.send");
      else expect(tools).toBeUndefined();
      if (previous) {
        expect(messages.slice(0, previous.length)).toEqual(previous);
        expect(JSON.stringify(tools)).toBe(schemas);
      }
      previous = structuredClone(messages);
      schemas = JSON.stringify(tools);
      history = buildTurnHistory(messages, "research complete");
    }
  });

  it("publishes the same delegation controls in compact and normal schemas", () => {
    const definitions = getToolDefinitions();
    for (const name of SUBAGENT_TOOL_NAMES) {
      expect(definitions.some((definition) => definition.name === name)).toBe(true);
      expect(getCompactToolDefinitions().some((definition) => definition.name === name)).toBe(true);
    }
  });
});

describe("main agent git commands while shared writers are live", () => {
  const live = { hasSharedWriters: true } as unknown as SubagentManager;
  const idle = { hasSharedWriters: false } as unknown as SubagentManager;
  const shell = (command: string): ToolCall => ({ name: "shell.exec", args: { command } });
  const refusal = (subcommand: string): string =>
    `Blocked while subagents edit the shared tree: git ${subcommand} can overwrite their files. Wait for them to settle or stop them.`;

  it("refuses git stash and git commit while a shared child is live and allows git status", () => {
    expect(sharedTreeGitRefusal(live, shell("git stash"))).toBe(refusal("stash"));
    expect(sharedTreeGitRefusal(live, shell('git commit -am "wip"'))).toBe(refusal("commit"));
    expect(sharedTreeGitRefusal(live, shell("cd src && sh -c 'git checkout -- .'"))).toBe(refusal("checkout"));
    expect(sharedTreeGitRefusal(live, { name: "terminal.send", args: { id: "t1", text: "git reset --hard" } })).toBe(refusal("reset"));
    for (const command of ["git status", "git stash list", "git diff --stat", "git log --oneline", "git add src/a.ts"]) {
      expect(sharedTreeGitRefusal(live, shell(command))).toBeUndefined();
    }
  });

  it("refuses nothing without live shared children", () => {
    expect(sharedTreeGitRefusal(idle, shell("git stash"))).toBeUndefined();
    expect(sharedTreeGitRefusal(undefined, shell('git commit -m "x"'))).toBeUndefined();
  });
});

describe("subagent.integrate arguments", () => {
  it("passes rebase and markers to the manager and keeps markers to apply", async () => {
    const integrate = vi.fn(async () => ({ ...run, mode: "implement" as const }));
    const { manager, context, signal } = fixture();
    const owner = Object.assign(manager, { integrate }) as unknown as SubagentManager;
    const call = (args: Record<string, unknown>) => runSubagentTool({ name: "subagent.integrate", args: { id: run.id, attempt: 1, ...args } }, { ...context, manager: owner, mode: "agent" }, signal);
    expect((await call({ action: "rebase" })).ok).toBe(true);
    expect((await call({ action: "apply", markers: true })).ok).toBe(true);
    expect(integrate.mock.calls.map((args) => [args[1], args[3]])).toEqual([["rebase", { markers: false }], ["apply", { markers: true }]]);
    for (const args of [{ action: "discard", markers: true }, { action: "apply", markers: "yes" }]) {
      expect((await call(args)).output).toBe("markers applies only to action=apply and must be true or false.");
    }
    expect((await call({ action: "merge" })).output).toBe("action must be apply, discard or rebase.");
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { CompletionRequest, CompletionResult, NativeToolCall } from "../../src/types.js";
import type { SubagentMessage, SubagentRun, SubagentWorkerInput, SubagentWorkspace } from "../../src/agent/subagents/types.js";

vi.mock("../../src/llm/router.js", () => ({ streamWithProvider: vi.fn() }));
vi.mock("../../src/tools/registry.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../../src/tools/registry.js")>(), runToolCall: vi.fn() }));
vi.mock("../../src/llm/capability/tool-dialect.js", () => ({ resolveToolDialect: vi.fn(() => "openai") }));
vi.mock("../../src/store/context-limits.js", () => ({ customContextLimit: vi.fn(() => undefined) }));
vi.mock("../../src/llm/context-windows.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/llm/context-windows.js")>(),
  effectiveContextWindowTokens: vi.fn(() => 128_000), modelMaxOutputTokens: vi.fn(() => 4096),
}));

import { streamWithProvider } from "../../src/llm/router.js";
import { runToolCall } from "../../src/tools/registry.js";
import { obtainSudoPassword, resetSudoSession } from "../../src/tools/sudo-session.js";
import { resetKnownSecrets } from "../../src/security/known-secrets.js";
import { resolveToolDialect } from "../../src/llm/capability/tool-dialect.js";
import { effectiveContextWindowTokens } from "../../src/llm/context-windows.js";
import { highestReasoningPreference } from "../../src/llm/lowest-reasoning.js";
import { runSubagent } from "../../src/agent/subagents/worker.js";
import { normalizeScope } from "../../src/agent/subagents/scope.js";
import { claimOwnerId, ClaimRegistry } from "../../src/agent/subagents/claims.js";

const REPORT = `Status: complete
## Summary
Renamed the answer export and updated its only caller inside the owned scope.
## Changes
- src/example.ts: exports the new constant name.
## Verification
Ran npx tsc --noEmit: passed.
## Handoff
None.`;

const completion = (text: string, toolCalls?: NativeToolCall[]): CompletionResult =>
  ({ provider: "openai", model: "gpt-4.1", text, toolCalls, finishReason: toolCalls ? "tool_calls" : "stop" });

describe("implementation subagent worker", () => {
  let temporary: string;
  let cwd: string;
  let input: SubagentWorkerInput;

  beforeEach(async () => {
    vi.resetAllMocks();
    vi.mocked(resolveToolDialect).mockReturnValue("openai");
    vi.mocked(effectiveContextWindowTokens).mockReturnValue(128_000);
    vi.mocked(runToolCall).mockResolvedValue({ ok: true, output: "Wrote file" });
    temporary = await realpath(await mkdtemp(join(tmpdir(), "subagent-implement-")));
    cwd = join(temporary, "workspace");
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(join(cwd, "src/example.ts"), "export const answer = 42;\n");
    const workspace: SubagentWorkspace = { isolation: "shared", source: cwd, checkout: cwd, cwd };
    const run: SubagentRun = {
      id: "child-impl", parentSessionId: "parent", attempt: 1, title: "Rename export",
      prompt: "Rename answer to ANSWER", cwd, mode: "implement", scope: normalizeScope(["src/example.ts"], cwd),
      provider: "openai", model: "gpt-4.1", status: "running", createdAt: 1, updatedAt: 1, events: [],
    };
    input = {
      run, workspace, signal: new AbortController().signal, emit: vi.fn(),
      authorize: vi.fn(async () => true),
      siblings: () => [{ id: "other", title: "Database layer", mode: "implement", scope: normalizeScope(["src/db"], cwd) }],
    };
  });

  afterEach(async () => {
    resetSudoSession();
    resetKnownSecrets();
    await rm(temporary, { recursive: true, force: true });
  });

  it("keeps per-command consent separate from the shared masked sudo prompt", async () => {
    const workspace = { ...input.workspace!, isolation: "worktree" as const };
    const requestSecret = vi.fn(async () => "local-sudo-fixture");
    const runAuth = vi.fn(async () => ({ ok: true, output: "" }));
    const calls = ["a", "b"].map(id => ({ id, name: "shell.exec", args: { command: "sudo whoami" } }));
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion("", calls)).mockResolvedValueOnce(completion(REPORT));
    vi.mocked(runToolCall).mockImplementation(async (_call, options) => {
      const auth = await obtainSudoPassword({ requestSecret: options?.requestSecret, title: "Access", prompt: "Password?" }, {
        getStoredPassword: async () => undefined, runAuth,
      });
      return { ok: auth.status === "granted", output: auth.status };
    });
    await expect(runSubagent({ ...input, workspace, requestSecret })).resolves.toBe(REPORT);
    expect(input.authorize).toHaveBeenCalledTimes(2);
    expect(requestSecret).toHaveBeenCalledOnce();
    expect(runAuth).toHaveBeenCalledOnce();
    expect(JSON.stringify(vi.mocked(streamWithProvider).mock.calls)).not.toContain("local-sudo-fixture");
    const reuse = await obtainSudoPassword({ requestSecret, title: "Access", prompt: "Password?" }, { getStoredPassword: async () => undefined, runAuth });
    expect(reuse).toMatchObject({ status: "granted", fromCache: true });
    expect(requestSecret).toHaveBeenCalledOnce();
  });

  it.each(["worktree", "shared"] as const)("never prompts or executes a rejected %s command", async isolation => {
    const workspace = { ...input.workspace!, isolation };
    const requestSecret = vi.fn(async () => undefined);
    const authorize = vi.fn(async () => false);
    const calls = [{ id: "denied", name: "shell.exec", args: { command: "sudo whoami" } }];
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion("", calls)).mockResolvedValueOnce(completion(REPORT));
    await runSubagent({ ...input, workspace, requestSecret, authorize });
    expect(runToolCall).not.toHaveBeenCalled();
    expect(requestSecret).not.toHaveBeenCalled();
    expect(authorize).toHaveBeenCalledTimes(1);
  });

  it("uses a lean, cache-stable prefix with coding tools only and maximum reasoning", async () => {
    const requests: CompletionRequest[] = [];
    vi.mocked(streamWithProvider).mockImplementation(async (request) => {
      requests.push(structuredClone({ ...request, onGenerationProgress: undefined }));
      return requests.length === 1
        ? completion("Editing", [{ id: "w1", name: "fs.write", args: { path: "src/example.ts", content: "export const ANSWER = 42;\n" } }])
        : completion(REPORT);
    });
    await expect(runSubagent(input)).resolves.toBe(REPORT);
    const names = requests[0]!.tools!.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["fs.read", "fs.edit", "fs.write", "fs.delete", "shell.exec", "web.search"]));
    expect(names.filter((name) => /^(?:plan|task|main)\./.test(name))).toEqual(["main.send"]);
    expect(names.filter(name => /^(user|creds|job)\./.test(name))).toEqual(["user.ask", "job.read", "creds.list", "creds.get"]);
    expect(names.some(name => /^(?:subagent|mcp|terminal|turn|agent|rea)\./.test(name))).toBe(false);
    const system = requests[0]!.messages[0]!.content;
    expect(system).toMatch(/^You are an isolated implementation subagent/);
    expect(system).toContain("without compromising correctness, performance, or verification");
    expect(system).toContain("With isolation shared, other agents edit the same tree at the same time.");
    expect(system).toContain("Run formatters, fixers and codemods only on paths you own; a tree-wide run rewrites other agents' files.");
    expect(system).toContain("Use partial if blocked; the parent reviews your changes.");
    expect(system).not.toContain("inspection-only");
    expect(system).not.toMatch(/ACTIVE PLAN|ORCHESTRATION|# TOOLS|BACKGROUND \/ LONG-RUNNING/);
    expect(requests[0]).toMatchObject({ purpose: "turn", thinking: highestReasoningPreference("openai", "gpt-4.1") });
    expect(requests[1]!.messages.slice(0, requests[0]!.messages.length)).toEqual(requests[0]!.messages);
    expect(requests[1]!.tools).toEqual(requests[0]!.tools);
    const assignment = JSON.parse(requests[0]!.messages[1]!.content);
    expect(assignment).toMatchObject({ cwd, mainRoot: cwd, isolation: "shared", scope: ["src/example.ts"], concurrent: [{ title: "Database layer", scope: ["src/db"] }] });
    expect(vi.mocked(runToolCall)).toHaveBeenCalledWith(
      expect.objectContaining({ name: "fs.write", args: expect.objectContaining({ path: join(cwd, "src/example.ts") }) }),
      expect.anything(),
    );
  });

  it("runs wire-named native writes and shell calls like the main agent", async () => {
    const calls = [
      { id: "w1", name: "fs_write", args: { path: "src/example.ts", content: "export const ANSWER = 42;\n" } },
      { id: "s1", name: "shell_exec", args: { command: "echo ok" } },
    ];
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion("", calls)).mockResolvedValueOnce(completion(REPORT));
    await expect(runSubagent(input)).resolves.toBe(REPORT);
    expect(vi.mocked(runToolCall).mock.calls.map(([call]) => call.name)).toEqual(["fs.write", "shell.exec"]);
  });

  it("honors a smaller implementation budget, closes pending tool ids and never replays the remaining edit", async () => {
    const writes = ["first", "second"].map(id => ({ id, name: "fs.write", args: { path: "src/example.ts", content: id } }));
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion("", writes)).mockResolvedValueOnce(completion(REPORT));
    const saveCheckpoint = vi.fn<NonNullable<SubagentWorkerInput["saveCheckpoint"]>>();
    const run = { ...input.run, maxToolCalls: 1 };
    await expect(runSubagent({ ...input, run, saveCheckpoint })).resolves.toMatchObject({ status: "paused", reason: "tool_calls", toolCalls: 1 });
    const checkpoint = saveCheckpoint.mock.calls.at(-1)![0];
    expect(checkpoint.pending).toBeUndefined();
    expect(checkpoint.messages.at(-1)).toMatchObject({ role: "tool", toolCallId: "second", ok: false });
    await runSubagent({ ...input, run: { ...run, attempt: 2 }, checkpoint, followup: { prompt: "Report current progress only" } });
    expect(runToolCall).toHaveBeenCalledOnce();
    const request = vi.mocked(streamWithProvider).mock.calls.at(-1)![0];
    expect(request.messages.slice(0, checkpoint.messages.length)).toEqual(checkpoint.messages);
    expect(request.messages.at(-1)?.content).toContain("Report current progress only");
  });

  it("supersedes pending writes at a tool boundary and keeps the sent prefix", async () => {
    const direction = "Inspect the first change only";
    const writes = ["first", "second"].map(id => ({ id, name: "fs.write", args: { path: "src/example.ts", content: id } }));
    const takeMessages = vi.fn<() => readonly SubagentMessage[]>(() => []);
    vi.mocked(runToolCall).mockImplementationOnce(async () => {
      takeMessages.mockReturnValueOnce([{ id: "correction", from: "user", text: direction, timestamp: 1 }]);
      return { ok: true, output: "Wrote file" };
    });
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion("", writes)).mockResolvedValueOnce(completion(REPORT));
    await expect(runSubagent({ ...input, takeMessages })).resolves.toBe(REPORT);
    expect(runToolCall).toHaveBeenCalledOnce();
    const [first, next] = vi.mocked(streamWithProvider).mock.calls;
    const messages = next![0].messages;
    expect(messages.slice(0, first![0].messages.length)).toEqual(first![0].messages);
    expect(messages.at(-2)).toMatchObject({ role: "tool", toolCallId: "second", ok: false });
    expect(messages.at(-1)?.content).toContain(direction);
    expect(messages.at(-1)?.content).toContain("from the user");
  });

  it("hands a concrete blocker back as partial without another provider call", async () => {
    const partial = REPORT.replace("Status: complete", "Status: partial").replace("None.", "Needs permission to run the integration check.");
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion(partial));
    await expect(runSubagent(input)).resolves.toBe(partial);
    expect(streamWithProvider).toHaveBeenCalledOnce();
  });

  it("rejects writes outside the owned scope without executing them", async () => {
    const requests: CompletionRequest[] = [];
    vi.mocked(streamWithProvider).mockImplementation(async (request) => {
      requests.push(structuredClone({ ...request, onGenerationProgress: undefined }));
      return requests.length === 1
        ? completion("Editing", [{ id: "w1", name: "fs.write", args: { path: "src/db/index.ts", content: "x" } }])
        : completion(REPORT);
    });
    await runSubagent(input);
    expect(vi.mocked(runToolCall)).not.toHaveBeenCalled();
    const result = requests[1]!.messages.find((message) => message.role === "tool");
    expect(result?.content).toMatch(/outside your owned scope[\s\S]*Database layer/);
  });

  it("asks the session policy before gated calls and reports denials", async () => {
    vi.mocked(input.authorize!).mockResolvedValue(false);
    const requests: CompletionRequest[] = [];
    vi.mocked(streamWithProvider).mockImplementation(async (request) => {
      requests.push(structuredClone({ ...request, onGenerationProgress: undefined }));
      return requests.length === 1
        ? completion("Editing", [{ id: "w1", name: "fs.write", args: { path: "src/example.ts", content: "x" } }])
        : completion(REPORT);
    });
    await runSubagent(input);
    expect(input.authorize).toHaveBeenCalledWith(
      expect.objectContaining({ name: "fs.write" }), expect.objectContaining({ level: "confirm" }), { signal: expect.any(AbortSignal) },
    );
    expect(vi.mocked(runToolCall)).not.toHaveBeenCalled();
    expect(requests[1]!.messages.find((message) => message.role === "tool")?.content).toMatch(/Denied by the session permission policy/);
  });

  it("keeps working after rounds that only used unknown tool names", async () => {
    const unknown = ["fs.reed", "plan.make", "repo.search"].map((name, index) => completion("", [{ id: `u${index}`, name, args: {} }]));
    const write = completion("", [{ id: "w1", name: "fs.write", args: { path: "src/example.ts", content: "export const ANSWER = 42;\n" } }]);
    vi.mocked(streamWithProvider)
      .mockResolvedValueOnce(unknown[0]!).mockResolvedValueOnce(unknown[1]!).mockResolvedValueOnce(unknown[2]!)
      .mockResolvedValueOnce(write).mockResolvedValueOnce(completion(REPORT));
    await expect(runSubagent(input)).resolves.toBe(REPORT);
    expect(vi.mocked(runToolCall).mock.calls.map(([call]) => call.name)).toEqual(["fs.write"]);
    const reply = vi.mocked(streamWithProvider).mock.calls[1]![0].messages.find((message) => message.toolCallId === "u0");
    expect(reply?.content).toContain("Tool denied: fs.reed is not one of this subagent's tools. Did you mean fs.read?");
    expect(reply?.content).toMatch(/Use one of: .*fs\.edit.*fs\.write/);
  });

  it("names the refused calls when repeated refusals stop the child", async () => {
    const outside = () => completion("", [{ id: "w1", name: "fs.write", args: { path: "src/db/index.ts", content: "x" } }]);
    vi.mocked(streamWithProvider).mockResolvedValueOnce(outside()).mockResolvedValueOnce(outside()).mockResolvedValueOnce(outside());
    await expect(runSubagent(input)).rejects.toThrow(/three unsuccessful rounds\. Last issue: tool calls refused: fs\.write \(.*outside your owned scope/);
    expect(runToolCall).not.toHaveBeenCalled();
  });

  it("counts a repeated unknown tool name toward the repair limit", async () => {
    const typo = () => completion("", [{ id: "u1", name: "fs.reed", args: {} }]);
    vi.mocked(streamWithProvider).mockResolvedValueOnce(typo()).mockResolvedValueOnce(typo()).mockResolvedValueOnce(typo()).mockResolvedValueOnce(typo());
    await expect(runSubagent(input)).rejects.toThrow(/Last issue: tool calls refused: fs\.reed \(Tool denied: fs\.reed is not one of this subagent's tools/);
  });

  it("settles a punctuated completion on the first reply", async () => {
    const report = REPORT.replace("complete\n", "complete;\r\n");
    vi.mocked(streamWithProvider).mockResolvedValue(completion(report));
    await expect(runSubagent(input)).resolves.toBe(report);
    expect(streamWithProvider).toHaveBeenCalledTimes(1);
  });

  it("does not settle a completion missing verification", async () => {
    const report = REPORT.replace("complete\n", "complete;\n").replace("## Verification", "## Notes");
    vi.mocked(streamWithProvider).mockResolvedValue(completion(report));
    await expect(runSubagent(input)).rejects.toThrow(/invalid report/i);
    expect(streamWithProvider).toHaveBeenCalledTimes(3);
  });

  it("requires a prepared workspace and scope", async () => {
    await expect(runSubagent({ ...input, workspace: undefined })).rejects.toThrow(/prepared workspace/);
  });

  it("runs dependency installs, node -e and tests in a shared tree with GIT_OPTIONAL_LOCKS=0", async () => {
    const commands = ["npm install", 'node -e "process.exit(0)"', "npm test"];
    const calls = commands.map((command, index) => ({ id: `s${index}`, name: "shell.exec", args: { command } }));
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion("", calls)).mockResolvedValueOnce(completion(REPORT));
    await runSubagent(input);
    const executed = vi.mocked(runToolCall).mock.calls;
    expect(executed.map(([call]) => call.args.command)).toEqual(commands);
    for (const [, options] of executed) expect(options?.env).toMatchObject({ GIT_OPTIONAL_LOCKS: "0" });
  });

  it("refuses a shell write to a sibling's file and runs one to a free file", async () => {
    const registry = new ClaimRegistry();
    const self = claimOwnerId({ session: "parent", id: "child-impl" });
    await registry.reserve({ session: "parent", id: "child-impl", title: "Rename export" }, { root: cwd, scope: input.run.scope!, sharedFiles: [], claims: [], fixed: false, isolation: "shared" });
    await registry.reserve({ session: "parent", id: "other", title: "Database layer" }, { root: cwd, scope: normalizeScope(["src/db"], cwd), sharedFiles: [], claims: [], fixed: false, isolation: "shared" });
    const claims = {
      check: (paths: readonly string[], tool: "mcp") => registry.check(self, paths, tool),
      grant: (paths: readonly string[], tool: "mcp") => registry.grant(self, paths, tool),
      ownerOf: (path: string, includeDescendants = false) => registry.ownerOf(path, { includeDescendants, except: self }),
    };
    const requests: CompletionRequest[] = [];
    const calls = [
      { id: "sibling", name: "shell.exec", args: { command: "echo x > src/db/schema.ts" } },
      { id: "own", name: "shell.exec", args: { command: "echo x > src/own.ts" } },
    ];
    vi.mocked(streamWithProvider).mockImplementation(async (request) => {
      requests.push(structuredClone({ ...request, onGenerationProgress: undefined }));
      return requests.length === 1 ? completion("", calls) : completion(REPORT);
    });
    await runSubagent({ ...input, claims });
    expect(vi.mocked(runToolCall).mock.calls.map(([call]) => call.args.command)).toEqual(["echo x > src/own.ts"]);
    const results = requests[1]!.messages.filter((message) => message.role === "tool").map((message) => message.content);
    expect(results.join("\n")).toContain(`Write denied: ${join(cwd, "src/db/schema.ts")} belongs to subagent "Database layer" (other). Ask the parent with main.send instead of editing it.`);
    expect(results.find((content) => content.includes("Wrote file"))).toContain("Shell edits are not journaled here, so discard cannot revert them. Prefer the fs tools.");
  });
});

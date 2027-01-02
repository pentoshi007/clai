import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { CompletionRequest, CompletionResult, NativeToolCall, ToolCall } from "../../src/types.js";
import type { SubagentCheckpoint, SubagentRun, SubagentWorkerInput, SubagentWorkspace } from "../../src/agent/subagents/types.js";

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
import { resolveToolDialect } from "../../src/llm/capability/tool-dialect.js";
import { effectiveContextWindowTokens } from "../../src/llm/context-windows.js";
import { ProviderError } from "../../src/llm/http.js";
import { runSubagent } from "../../src/agent/subagents/worker.js";
import { rejectsSavedHistory } from "../../src/agent/subagents/settlement.js";
import { normalizeScope } from "../../src/agent/subagents/scope.js";

const IMPLEMENT_REPORT = `Status: complete
## Summary
Updated the export.
## Changes
- src/example.ts: exports the new value.
## Verification
git diff --stat shows one file.
## Handoff
None.`;

const RESEARCH_REPORT = `Status: complete
## Findings
src/example.ts exports answer.
## Evidence
src/example.ts:1 exports answer = 42.
## Next steps
None.
## Coverage gaps
None.`;

const completion = (text: string, toolCalls?: NativeToolCall[]): CompletionResult =>
  ({ provider: "openai", model: "gpt-4.1", text, toolCalls, finishReason: toolCalls ? "tool_calls" : "stop" });
const calls = (...entries: [string, Record<string, unknown>][]): CompletionResult =>
  completion("", entries.map(([name, args], index) => ({ id: `${name}-${index}-${JSON.stringify(args)}`, name, args })));
const read = (path: string): [string, Record<string, unknown>] => ["fs.read", { path }];
const check = (command: string): [string, Record<string, unknown>] => ["shell.exec", { command }];
const write = (content: string): [string, Record<string, unknown>] => ["fs.write", { path: "src/example.ts", content }];
const partialCheckpoint = (report: string): string => report.replace("Status: complete", "Status: partial");

describe("subagent worker resilience", () => {
  let temporary: string;
  let base: SubagentWorkerInput;
  let implement: SubagentWorkerInput;

  beforeEach(async () => {
    vi.resetAllMocks();
    vi.mocked(resolveToolDialect).mockReturnValue("openai");
    vi.mocked(effectiveContextWindowTokens).mockReturnValue(128_000);
    temporary = await realpath(await mkdtemp(join(tmpdir(), "subagent-resilience-")));
    const cwd = join(temporary, "workspace");
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(join(cwd, "src/example.ts"), "export const answer = 42;\n");
    const run: SubagentRun = {
      id: "child", parentSessionId: "parent", attempt: 1, title: "Child", prompt: "Inspect the export", cwd,
      provider: "openai", model: "gpt-4.1", status: "running", createdAt: 1, updatedAt: 1, events: [],
    };
    base = { run, signal: new AbortController().signal, emit: vi.fn() };
    const workspace: SubagentWorkspace = { isolation: "shared", source: cwd, checkout: cwd, cwd };
    implement = { ...base, run: { ...run, mode: "implement", scope: normalizeScope(["src/example.ts"], cwd) }, workspace, authorize: async () => true };
  });

  afterEach(async () => {
    await rm(temporary, { recursive: true, force: true });
  });

  const script = (...replies: CompletionResult[]) => {
    for (const reply of replies) vi.mocked(streamWithProvider).mockResolvedValueOnce(reply);
  };
  const toolResults = (outputs: (call: ToolCall) => { ok: boolean; output: string; exitCode?: number }) =>
    vi.mocked(runToolCall).mockImplementation(async (call) => outputs(call));

  it("keeps an implementation child working while failed checks still produce new evidence", async () => {
    toolResults((call) => ({ ok: false, exitCode: 1, output: `failure from ${String(call.args.command)}` }));
    script(calls(check("git log -1")), calls(check("git log -2")), calls(check("git log -3")), calls(check("git log -4")), completion(IMPLEMENT_REPORT));
    await expect(runSubagent(implement)).resolves.toBe(IMPLEMENT_REPORT);
  });

  it("still stops an implementation child that only repeats refused calls", async () => {
    script(...Array.from({ length: 3 }, (_, index) => calls(["fs.write", { path: `outside-${index}.ts`, content: "x" }])), completion(IMPLEMENT_REPORT));
    await expect(runSubagent(implement)).rejects.toThrow(/three unsuccessful rounds/);
    expect(runToolCall).not.toHaveBeenCalled();
  });

  it("counts the same check after a new edit as fresh verification", async () => {
    toolResults((call) => call.name === "shell.exec" ? { ok: false, exitCode: 1, output: "1 test failed" } : { ok: true, output: "Wrote file" });
    script(...Array.from({ length: 10 }, (_, index) => calls(write(`revision ${index}`), check("git diff --stat"))), completion(IMPLEMENT_REPORT));
    await expect(runSubagent(implement)).resolves.toBe(IMPLEMENT_REPORT);
  });

  it("still stops an implementation child that repeats one check without editing", async () => {
    toolResults(() => ({ ok: true, output: "same output" }));
    script(...Array.from({ length: 9 }, () => calls(check("git diff --stat"))), completion(IMPLEMENT_REPORT));
    await expect(runSubagent(implement)).rejects.toThrow(/same tool with unchanged output|three unsuccessful rounds/);
  });

  it("reads files again after compaction instead of returning a pointer", async () => {
    toolResults(() => ({ ok: true, output: "src/example.ts:1: export const answer = 42;" }));
    let asked = 0;
    script(calls(read("src/example.ts")), completion(partialCheckpoint(RESEARCH_REPORT)), calls(read("src/example.ts")), completion(RESEARCH_REPORT));
    await expect(runSubagent({ ...base, takeCompaction: () => ++asked === 1 })).resolves.toBe(RESEARCH_REPORT);
    expect(runToolCall).toHaveBeenCalledTimes(2);
  });

  it("does not punish an implementation child for re-reading after compaction", async () => {
    toolResults((call) => ({ ok: true, output: `contents of ${String(call.args.path)}` }));
    let asked = 0;
    const files = ["src/a.ts", "src/b.ts", "src/c.ts"];
    script(calls(...files.map(read)), completion(partialCheckpoint(IMPLEMENT_REPORT)), ...files.map((path) => calls(read(path))), completion(IMPLEMENT_REPORT));
    await expect(runSubagent({ ...implement, takeCompaction: () => ++asked === 1 })).resolves.toBe(IMPLEMENT_REPORT);
  });

  it("never replays an empty assistant turn after a truncated reply", async () => {
    script({ ...completion(""), finishReason: "length" }, completion(RESEARCH_REPORT));
    await expect(runSubagent(base)).resolves.toBe(RESEARCH_REPORT);
    const retried = vi.mocked(streamWithProvider).mock.calls[1]![0] as CompletionRequest;
    expect(retried.messages.filter((message) => message.role === "assistant" && !message.content.trim() && !message.toolCalls?.length)).toEqual([]);
  });

  it("overlaps network reads from one research batch and keeps results in order", async () => {
    const started: string[] = [];
    const release: (() => void)[] = [];
    vi.mocked(runToolCall).mockImplementation((call) => new Promise((done) => {
      started.push(String(call.args.query));
      release.push(() => done({ ok: true, output: `result for ${String(call.args.query)}` }));
    }));
    script(calls(["web.search", { query: "first" }], ["web.search", { query: "second" }], ["web.search", { query: "first" }]), completion(RESEARCH_REPORT));
    const emit = vi.fn();
    const running = runSubagent({ ...base, emit });
    await vi.waitFor(() => expect(started).toEqual(["first", "second"]));
    release[1]!();
    release[0]!();
    await expect(running).resolves.toBe(RESEARCH_REPORT);
    expect(started).toEqual(["first", "second"]);
    const request = vi.mocked(streamWithProvider).mock.calls[1]![0] as CompletionRequest;
    expect(request.messages.filter((message) => message.role === "tool").map((message) => message.content)).toEqual([
      expect.stringContaining("result for first"), expect.stringContaining("result for second"), expect.stringContaining("Reused earlier read"),
    ]);
    const tools = emit.mock.calls.map(([event]) => event).filter((event) => event.kind === "tool").map((event) => event.text.slice(0, 40));
    expect(tools.slice(0, 4)).toEqual([
      expect.stringContaining("Calling web.search"), expect.stringContaining("result for first"),
      expect.stringContaining("Calling web.search"), expect.stringContaining("result for second"),
    ]);
  });

  it("seals unrecorded calls instead of running them when a follow-up reaches an interrupted child", async () => {
    const controller = new AbortController();
    let checkpoint: SubagentCheckpoint | undefined;
    const saveCheckpoint = (saved: SubagentCheckpoint) => { checkpoint = structuredClone(saved); };
    vi.mocked(runToolCall).mockImplementation(async () => {
      controller.abort(new Error("Stopped by the parent"));
      return { ok: true, output: "contents" };
    });
    script(calls(read("src/example.ts"), read("src/other.ts")), completion(RESEARCH_REPORT));
    await expect(runSubagent({ ...base, signal: controller.signal, saveCheckpoint })).rejects.toThrow("Stopped by the parent");
    vi.mocked(runToolCall).mockClear();

    const followup = { prompt: "Only check the first file" };
    await expect(runSubagent({ ...base, run: { ...base.run, attempt: 2 }, checkpoint, followup, saveCheckpoint })).resolves.toBe(RESEARCH_REPORT);

    expect(runToolCall).not.toHaveBeenCalled();
    const [first, resumed] = vi.mocked(streamWithProvider).mock.calls.map(([request]) => request.messages);
    expect(resumed!.slice(0, first!.length)).toEqual(first);
    const results = resumed!.filter((message) => message.role === "tool");
    expect(results.map((message) => message.toolCallId)).toEqual(resumed![first!.length]!.toolCalls!.map((call) => call.id));
    expect(results.every((message) => message.content.includes("without a recorded result"))).toBe(true);
    expect(resumed!.at(-1)!.content).toContain("Only check the first file");
  });

  it("seals before converting the history when the follow-up runs on a text-only model", async () => {
    vi.mocked(resolveToolDialect).mockImplementation((_provider, model) => model === "text-only" ? "none" : "openai");
    const controller = new AbortController();
    let checkpoint: SubagentCheckpoint | undefined;
    const saveCheckpoint = (saved: SubagentCheckpoint) => { checkpoint = structuredClone(saved); };
    vi.mocked(runToolCall).mockImplementation(async () => {
      controller.abort(new Error("Stopped by the parent"));
      return { ok: true, output: "contents" };
    });
    script(calls(read("src/example.ts"), read("src/other.ts")), { ...completion(RESEARCH_REPORT), model: "text-only" });
    await expect(runSubagent({ ...base, signal: controller.signal, saveCheckpoint })).rejects.toThrow("Stopped by the parent");

    const run = { ...base.run, attempt: 2, chosenRoute: { provider: "openai" as const, model: "text-only" } };
    await expect(runSubagent({ ...base, run, checkpoint, followup: { prompt: "Report now" }, saveCheckpoint })).resolves.toBe(RESEARCH_REPORT);

    const resumed = vi.mocked(streamWithProvider).mock.calls[1]![0].messages;
    expect(resumed.filter((message) => message.role === "tool" || message.toolCalls)).toEqual([]);
    expect(resumed.filter((message) => message.content.includes("without a recorded result"))).toHaveLength(2);
    expect(resumed.at(-1)!.content).toContain("Report now");
  });

  it("answers every call when an interrupted text-only child continues on a native model", async () => {
    vi.mocked(resolveToolDialect).mockImplementation((_provider, model) => model === "text-only" ? "none" : "openai");
    const controller = new AbortController();
    let checkpoint: SubagentCheckpoint | undefined;
    const saveCheckpoint = (saved: SubagentCheckpoint) => { checkpoint = structuredClone(saved); };
    vi.mocked(runToolCall).mockImplementation(async () => {
      controller.abort(new Error("Stopped by the parent"));
      return { ok: true, output: "contents" };
    });
    const fences = ["src/example.ts", "src/other.ts"].map((path) => `\`\`\`tool\n{"name":"fs.read","args":{"path":"${path}"}}\n\`\`\``).join("\n");
    script({ ...completion(fences), model: "text-only" }, completion(RESEARCH_REPORT));
    const textOnly = { ...base.run, model: "text-only" };
    await expect(runSubagent({ ...base, run: textOnly, signal: controller.signal, saveCheckpoint })).rejects.toThrow("Stopped by the parent");

    const run = { ...textOnly, attempt: 2, chosenRoute: { provider: "openai" as const, model: "gpt-4.1" } };
    await expect(runSubagent({ ...base, run, checkpoint, followup: { prompt: "Report now" }, saveCheckpoint })).resolves.toBe(RESEARCH_REPORT);

    const resumed = vi.mocked(streamWithProvider).mock.calls[1]![0].messages;
    const asked = resumed.flatMap((message) => message.toolCalls ?? []).map((call) => call.id);
    const answered = resumed.flatMap((message) => message.role === "tool" ? [message.toolCallId] : []);
    expect(asked).toHaveLength(2);
    expect(answered).toEqual(asked);
    expect(resumed.at(-1)!.content).toContain("Report now");
  });

  it("reports an over-budget conversation as one that must be rebuilt rather than resumed", async () => {
    vi.mocked(effectiveContextWindowTokens).mockReturnValue(2000);
    const failure = await runSubagent(base).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ message: expect.stringContaining("request context budget exhausted") });
    expect(rejectsSavedHistory(failure)).toBe(true);
    expect(rejectsSavedHistory(new ProviderError("rate limited", 429))).toBe(false);
  });

  it("lets the router wait out transient errors when there is no other route", async () => {
    script(completion(RESEARCH_REPORT));
    await runSubagent(base);
    const options = vi.mocked(streamWithProvider).mock.calls[0]![2]!;
    expect(options.maxRetries).toBeUndefined();
    expect(options.retryRateLimits).toBeUndefined();
  });

  it("fails fast while another configured route remains and waits on the last one", async () => {
    const seen: { model: string | undefined; fast: boolean }[] = [];
    vi.mocked(streamWithProvider).mockImplementation(async (request, _onToken, options) => {
      seen.push({ model: request.model, fast: options?.maxRetries === 0 && options.retryRateLimits === false });
      if (request.model === "gpt-4.1") throw new ProviderError("rate limited", 429);
      return { ...completion(RESEARCH_REPORT), model: request.model! };
    });
    const modelChain = [{ provider: "openai" as const, model: "gpt-4.1" }, { provider: "openai" as const, model: "gpt-4.1-mini" }];
    await expect(runSubagent({ ...base, modelChain })).resolves.toBe(RESEARCH_REPORT);
    expect(seen).toEqual([{ model: "gpt-4.1", fast: true }, { model: "gpt-4.1", fast: true }, { model: "gpt-4.1-mini", fast: false }]);
  });
});

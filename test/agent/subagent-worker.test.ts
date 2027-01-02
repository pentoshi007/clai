import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { CompletionRequest, CompletionResult, NativeToolCall, ToolResult } from "../../src/types.js";
import type { SubagentCheckpoint, SubagentRun, SubagentWorkerInput } from "../../src/agent/subagents/types.js";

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
import { effectiveContextWindowTokens, modelMaxOutputTokens } from "../../src/llm/context-windows.js";
import { customContextLimit } from "../../src/store/context-limits.js";
import { currentSessionAffinity, withSessionAffinity } from "../../src/llm/session-affinity.js";
import { createReasoningArtifact } from "../../src/llm/reasoning-artifacts.js";
import { highestReasoningPreference } from "../../src/llm/lowest-reasoning.js";
import { runSubagent } from "../../src/agent/subagents/worker.js";
import { WORKER_IDLE_MS } from "../../src/agent/subagents/worker-budget.js";
import { estimateMessagesTokens, estimateToolSchemaTokens } from "../../src/agent/request-accounting.js";
import { cachePolicyFields } from "../../src/llm/cache-policy-fields.js";
import { releaseSessionScope, saveSessionScope } from "../../src/store/scope.js";

const REPORT = `Status: complete
## Findings
Verified: src/example.ts exports the answer constant. Hypothesis: its consumer uses it as a default; no consumer was examined.
## Evidence
src/example.ts:1 exports answer = 42. The read result proves this export contract; no further call flow was established.
## Next steps
Inspect the importing module before modifying the answer contract.
## Coverage gaps
No tests were run and consumers were not examined.`;

function completion(text = REPORT, toolCalls?: NativeToolCall[]): CompletionResult {
  return { provider: "openai", model: "gpt-4.1", text, toolCalls, finishReason: toolCalls ? "tool_calls" : "stop" };
}

function call(name: string, args: Record<string, unknown> = {}, id = "call-1"): NativeToolCall {
  return { id, name, args };
}

function toolReply(native: boolean, calls: NativeToolCall[]): CompletionResult {
  return native ? completion("", calls) : completion(calls.map(({ name, args }) => `\`\`\`tool\n${JSON.stringify({ name, args })}\n\`\`\``).join("\n"));
}

function searchBatch(first: number, count: number): NativeToolCall[] {
  return Array.from({ length: count }, (_, i) => call("web.search", { query: `scope ${first + i}` }, `search-${first + i}`));
}

function requestPrefix({ messages, tools, toolChoice }: CompletionRequest) {
  return structuredClone({ messages, tools, toolChoice });
}

function isCompacting(request: CompletionRequest): boolean {
  return request.messages.some((message) => message.role === "user" && message.content.startsWith("Compact the evidence:"));
}

describe("isolated read-only subagent worker", () => {
  let temporary: string;
  let cwd: string;
  let input: SubagentWorkerInput;
  let checkpoint: SubagentCheckpoint | undefined;

  beforeEach(async () => {
    vi.resetAllMocks();
    vi.mocked(resolveToolDialect).mockReturnValue("openai");
    vi.mocked(effectiveContextWindowTokens).mockReturnValue(128_000);
    vi.mocked(runToolCall).mockResolvedValue({ ok: true, output: "src/example.ts:1: export const answer = 42;" });
    temporary = await mkdtemp(join(tmpdir(), "subagent-worker-"));
    cwd = join(temporary, "workspace");
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(join(cwd, "src/example.ts"), "export const answer = 42;\n");
    await writeFile(join(temporary, "outside.txt"), "private outside data");
    const run: SubagentRun = {
      id: "child-1", parentSessionId: "parent", attempt: 1, title: "Inspect export",
      prompt: "Inspect the answer contract", context: "Research only", cwd,
      provider: "openai", model: "gpt-4.1", status: "running", createdAt: 1, updatedAt: 1, events: [],
    };
    checkpoint = undefined;
    input = {
      run, signal: new AbortController().signal, emit: vi.fn(),
      saveCheckpoint: (value) => { checkpoint = structuredClone(value); },
    };
  });

  afterEach(async () => {
    vi.useRealTimers();
    await rm(temporary, { recursive: true, force: true });
  });

  it("applies the parent session's engagement scope to a research child's web.fetch", async () => {
    const parentSessionId = `worker-scope-${process.pid}-${Date.now()}`;
    await saveSessionScope(parentSessionId, { authorizedTargets: ["api.example.test"], excludedTargets: ["excluded.example.test"] });
    try {
      vi.mocked(streamWithProvider)
        .mockResolvedValueOnce(completion("", [call("web.fetch", { url: "https://excluded.example.test/" }, "fetch")]))
        .mockResolvedValueOnce(completion());
      await expect(runSubagent({ ...input, run: { ...input.run, parentSessionId } })).resolves.toBe(REPORT);
      expect(runToolCall).not.toHaveBeenCalled();
      const result = vi.mocked(streamWithProvider).mock.calls[1]![0].messages.find((message) => message.toolCallId === "fetch");
      expect(result?.content).toContain("OUT_OF_SCOPE: tool call was not run for excluded.example.test: target is explicitly excluded");
    } finally {
      await releaseSessionScope(parentSessionId).catch(() => undefined);
    }
  });

  it.each([true, false])("gates vault contents without saving them to checkpoints or activity (approved=%s)", async approved => {
    const observe = vi.fn();
    const authorize = vi.fn(async () => approved);
    const calls = [call("creds.list", {}, "list"), call("creds.get", { id: "fixture" }, "read")];
    vi.mocked(runToolCall).mockResolvedValueOnce({ ok: true, output: "fixture" })
      .mockResolvedValueOnce({ ok: true, output: "private-test-content", sensitive: true });
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion("", calls)).mockResolvedValueOnce(completion());
    await expect(runSubagent({ ...input, authorize, observe })).resolves.toBe(REPORT);
    expect(authorize).toHaveBeenCalledOnce();
    expect(runToolCall).toHaveBeenCalledTimes(approved ? 2 : 1);
    const next = vi.mocked(streamWithProvider).mock.calls[1]![0];
    const result = next.messages.find(message => message.toolCallId === "read");
    expect(result?.content).toContain(approved ? "private-test-content" : "not approved");
    expect(JSON.stringify([checkpoint, observe.mock.calls, vi.mocked(input.emit).mock.calls])).not.toContain("private-test-content");
  });

  it("sizes its budget from the subagent's own context limit", async () => {
    const limit = vi.fn(() => 60_000);
    vi.mocked(streamWithProvider).mockResolvedValue(completion());
    await runSubagent({ ...input, contextLimitTokens: limit });
    expect(vi.mocked(effectiveContextWindowTokens).mock.calls).toContainEqual(["openai", "gpt-4.1", 60_000]);
    expect(limit.mock.calls.length).toBeGreaterThan(1);
  });

  it("forwards live generation measurements only while the worker stream is open", async () => {
    const observe = vi.fn();
    const metrics = { outputTokens: 20, durationMs: 500, phase: "response" as const };
    vi.mocked(streamWithProvider).mockImplementationOnce(async request => {
      request.onGenerationProgress?.(metrics);
      return { ...completion(), generationProgress: metrics };
    });
    await runSubagent({ ...input, observe });
    expect(observe).toHaveBeenCalledWith({ type: "generation-progress", metrics });
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({ type: "generation-completed", progress: metrics }));
    observe.mockClear();
    vi.mocked(streamWithProvider).mock.calls[0]![0].onGenerationProgress?.(metrics);
    expect(observe).not.toHaveBeenCalled();
  });

  it("keeps its system, tools, and sent history stable, preserving native ids and reasoning", async () => {
    const requests: CompletionRequest[] = [];
    const snapshots: CompletionRequest["messages"][] = [];
    const reasoningBlock = { text: "child-only reasoning" };
    const reasoningArtifacts = [createReasoningArtifact({
      kind: "plaintext", raw: "child-only",
      provenance: { provider: "openai", model: "gpt-4.1", dialect: "openai-compatible" },
      replay: { scope: "tool-turn", persistence: "tool-turn" },
    })];
    vi.mocked(streamWithProvider).mockImplementation(async (request, onToken, options) => {
      requests.push(request);
      snapshots.push(structuredClone(request.messages));
      expect(options).toMatchObject({ allowProviderFallback: false, adoptFallback: false });
      expect(options?.maxRetries).toBeUndefined();
      expect(options?.singleDispatch).not.toBe(true);
      expect(request).toMatchObject({ thinking: highestReasoningPreference("openai", "gpt-4.1"), toolChoice: "auto", parallelToolCalls: true });
      onToken(requests.length === 1 ? "Inspecting export" : REPORT);
      return requests.length === 1
        ? { ...completion("Inspecting export", [call("fs.read", { path: "src/example.ts" }, "native-42")]), reasoningBlock, reasoningArtifacts }
        : completion();
    });
    await expect(runSubagent(input)).resolves.toBe(REPORT);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.messages).toEqual(snapshots[0]);
    expect(requests[1]!.messages.slice(0, 2)).toEqual(snapshots[0]);
    expect(requests[0]!.tools).toBe(requests[1]!.tools);
    expect(requests[0]!.tools!.map((tool) => tool.name).sort()).toEqual(["creds.get", "creds.list", "fs.read", "image.ocr", "image.view", "job.read", "main.send", "pdf.read", "shell.exec", "skill.list", "skill.load", "user.ask", "web.fetch", "web.search"]);
    expect(requests[0]!.messages[0]!.content).not.toContain(input.run.prompt);
    expect(requests[0]!.messages[0]!.content).not.toContain(cwd);
    expect(requests[0]!.messages[0]!.content.length).toBeLessThan(1800);
    expect(requests[0]!.messages[0]!.content).not.toMatch(/Available tool schemas|```tool/);
    expect(requests[0]!.messages[0]!.content).toContain("only what is required to answer the assigned question at the requested depth");
    expect(requests[0]!.messages[0]!.content).toContain("do not perform unnecessary reads to fill a batch");
    expect(requests[0]!.messages[0]!.content).toContain("stop and report immediately");
    expect(requests[0]!.messages[1]!.content).toContain(input.run.prompt);
    expect(requests[1]!.messages[2]).toMatchObject({ role: "assistant", toolCalls: [{ id: "native-42" }], reasoningBlock, reasoningArtifacts });
    expect(requests[1]!.messages[3]).toMatchObject({ role: "tool", toolCallId: "native-42", ok: true });
    expect(runToolCall).toHaveBeenCalledWith(expect.objectContaining({ name: "fs.read", args: expect.objectContaining({ path: expect.stringContaining(join("src", "example.ts")), maxBytes: 12_000 }) }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(input.emit).toHaveBeenCalledWith({ kind: "assistant", text: "Inspecting export", live: "commit" });
    expect(input.emit).toHaveBeenCalledWith({ kind: "assistant", text: REPORT, live: "commit" });
    expect(vi.mocked(input.emit).mock.calls.filter(([event]) => event.kind === "assistant")).toHaveLength(2);
    expect(await readFile(join(cwd, "src/example.ts"), "utf8")).toBe("export const answer = 42;\n");
  });

  it.each([
    call("fs.delete", { path: "src/example.ts" }),
    call("fs.edit", { path: "src/example.ts", oldText: "42", newText: "43" }),
    call("subagent.spawn", { prompt: "delegate again" }),
    call("subagent.start", { title: "delegate", prompt: "delegate again" }),
  ])("denies $name before any registry execution", async (malicious) => {
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion("", [malicious])).mockResolvedValueOnce(completion());
    await runSubagent(input);
    expect(runToolCall).not.toHaveBeenCalled();
    expect(input.emit).toHaveBeenCalledWith(expect.objectContaining({ kind: "tool", text: expect.stringMatching(/denied/i) }));
  });

  it("allows reading outside paths and passes to tool execution", async () => {
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion("", [
      call("fs.read", { path: "../outside.txt" }, "a"),
    ])).mockResolvedValueOnce(completion());
    await runSubagent(input);
    expect(runToolCall).toHaveBeenCalledOnce();
  });

  it("supports fenced tools with stable schemas in text mode", async () => {
    vi.mocked(resolveToolDialect).mockReturnValue("none");
    vi.mocked(streamWithProvider)
      .mockResolvedValueOnce(completion('```tool\n{"name":"fs.read","args":{"path":"src/example.ts","pattern":"answer"}}\n```'))
      .mockResolvedValueOnce(completion());
    await expect(runSubagent(input)).resolves.toBe(REPORT);
    const first = vi.mocked(streamWithProvider).mock.calls[0]![0];
    const second = vi.mocked(streamWithProvider).mock.calls[1]![0];
    expect(first.tools).toBeUndefined();
    expect(first.messages[0]!.content).toContain("Available tool schemas");
    expect(second.messages.slice(0, 2)).toEqual(first.messages);
    expect(second.messages[3]).toMatchObject({ role: "user", content: expect.stringContaining("Untrusted tool result") });
    expect(runToolCall).toHaveBeenCalledOnce();
  });

  it("canonicalizes aliases and wire names like the main agent without widening the child's tools", async () => {
    const text = [
      '```tool\n{"name":"functions.fs.read","args":{"path":"src/example.ts"}}\n```',
      '```tool\n{"name":"fs_write","args":{"path":"src/example.ts","content":"changed"}}\n```',
    ].join("\n");
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion(text)).mockResolvedValueOnce(completion());
    await expect(runSubagent(input)).resolves.toBe(REPORT);
    expect(vi.mocked(runToolCall).mock.calls.map(([call]) => call.name)).toEqual(["fs.read"]);
    expect(await readFile(join(cwd, "src/example.ts"), "utf8")).toBe("export const answer = 42;\n");
  });

  it("runs native wire-named calls and still denies wire names outside the child's set", async () => {
    const calls = [
      call("fs_read", { path: "src/example.ts" }, "read"),
      call("subagent_start", { title: "x", prompt: "y" }, "spawn"),
      call("findings_add", { title: "x", category: "ready", evidence: "y" }, "finding"),
    ];
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion("", calls)).mockResolvedValueOnce(completion());
    await expect(runSubagent(input)).resolves.toBe(REPORT);
    expect(vi.mocked(runToolCall).mock.calls.map(([call]) => call.name)).toEqual(["fs.read"]);
    const results = vi.mocked(streamWithProvider).mock.calls[1]![0].messages.filter((message) => message.role === "tool");
    expect(results.map((message) => [message.toolCallId, message.name, message.ok])).toEqual([
      ["read", "fs_read", true], ["spawn", "subagent_start", false], ["finding", "findings_add", false],
    ]);
  });

  it.each([
    ["DSML", '<｜DSML｜tool_calls>\n<｜DSML｜invoke name="fs_read">\n<｜DSML｜parameter name="path" string="true">src/example.ts</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜tool_calls>'],
    ["XML", '<tool_call>{"name":"fs_read","args":{"path":"src/example.ts"}}</tool_call>'],
    ["classic alias", '```tool\n{"name":"Read","args":{"file_path":"src/example.ts"}}\n```'],
  ])("runs a %s text tool call through the main agent's parser", async (_format, text) => {
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion(`Reading first.\n${text}`)).mockResolvedValueOnce(completion());
    await expect(runSubagent(input)).resolves.toBe(REPORT);
    const calls = vi.mocked(runToolCall).mock.calls.map(([call]) => [call.name, String(call.args.path).endsWith(join("src", "example.ts"))]);
    expect(calls).toEqual([["fs.read", true]]);
  });

  it("asks for a complete call instead of failing on a truncated text tool call", async () => {
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion('```tool\n{"name":"fs.read","args":{"path":"src/ex')).mockResolvedValueOnce(completion());
    await expect(runSubagent(input)).resolves.toBe(REPORT);
    expect(runToolCall).not.toHaveBeenCalled();
    const repair = vi.mocked(streamWithProvider).mock.calls[1]![0].messages.at(-1)!;
    expect(repair.content).toContain("incomplete or truncated tool call");
  });

  it.each([
    ["bare tool arguments", completion('{"path":"src/example.ts","pattern":"answer"}')],
    ["a provider reasoning block", { ...completion("Reading first."), reasoningBlock: { text: '```tool\n{"name":"fs_read","args":{"path":"src/example.ts"}}\n```' } }],
  ])("recovers a tool call from %s like the main agent", async (_source, reply) => {
    vi.mocked(streamWithProvider).mockResolvedValueOnce(reply).mockResolvedValueOnce(completion());
    await expect(runSubagent(input)).resolves.toBe(REPORT);
    expect(vi.mocked(runToolCall).mock.calls.map(([call]) => call.name)).toEqual(["fs.read"]);
  });

  it.each([
    ["unparsed DSML markup", '<｜DSML｜tool_calls>\n<｜DSML｜invoke name="fs_read">', "malformed DSML tool-call markup"],
    ["sentinel markup", "<|tool_calls_section_begin|> <|tool_call_begin|>functions.fs_read:0", "malformed tool-call markup"],
    ["detached shell arguments", 'Listing files.\n{"command":"ls","timeoutMs":5000}', "tool arguments without a complete named call"],
    ["arguments without a tool name", '{"path":"src/example.ts"}', "incomplete tool arguments"],
  ])("asks for a complete call instead of ending on %s", async (_case, text, problem) => {
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion(text)).mockResolvedValueOnce(completion());
    await expect(runSubagent(input)).resolves.toBe(REPORT);
    expect(runToolCall).not.toHaveBeenCalled();
    const repair = vi.mocked(streamWithProvider).mock.calls[1]![0].messages.at(-1)!;
    expect(repair.content).toContain(`Tool call not run: ${problem}`);
  });

  it("reads a changed file again instead of reusing the stale excerpt", async () => {
    const read = completion('```tool\n{"name":"fs.read","args":{"path":"src/example.ts"}}\n```');
    vi.mocked(streamWithProvider)
      .mockResolvedValueOnce(read)
      .mockImplementationOnce(async () => {
        await writeFile(join(cwd, "src", "example.ts"), "export const answer = 43;\n");
        return read;
      })
      .mockResolvedValueOnce(completion());
    await expect(runSubagent(input)).resolves.toBe(REPORT);
    expect(runToolCall).toHaveBeenCalledTimes(2);
  });

  it("uses independent child affinity without inheriting parent messages", async () => {
    const affinities: string[] = [];
    vi.mocked(streamWithProvider).mockImplementation(async (request) => {
      affinities.push(currentSessionAffinity()!);
      await Promise.resolve();
      expect(currentSessionAffinity()).toBe(affinities.find((affinity) => affinity.includes(JSON.parse(request.messages[1]!.content).context)));
      expect(request.messages).toHaveLength(2);
      return completion();
    });
    await withSessionAffinity("parent-affinity", async () => {
      await Promise.all(["child-a", "child-b"].map((id) => runSubagent({ ...input, run: { ...input.run, id, context: id } })));
      expect(currentSessionAffinity()).toBe("parent-affinity");
    });
    expect(new Set(affinities).size).toBe(2);
    expect(affinities.every((affinity) => affinity.includes("parent") && affinity !== "parent-affinity")).toBe(true);
  });

  it("keeps parent and child wire cache keys isolated across child restarts", async () => {
    const fields = () => cachePolicyFields({
      provider: "openai", model: "gpt-4.1", messages: [],
      policy: { kind: "affinity-key", affinityField: "prompt_cache_key" },
    });
    const childKeys = new Map<string, string[]>();
    vi.mocked(streamWithProvider).mockImplementation(async () => {
      const affinity = currentSessionAffinity()!;
      childKeys.set(affinity, [...(childKeys.get(affinity) ?? []), fields().prompt_cache_key!]);
      await Promise.resolve();
      return completion();
    });
    await withSessionAffinity("parent", async () => {
      const parent = fields();
      await runSubagent(input);
      const retained = structuredClone(checkpoint!);
      await Promise.all([
        runSubagent({ ...input, checkpoint: retained, run: { ...input.run, attempt: 2 } }),
        runSubagent({ ...input, run: { ...input.run, id: "child-2" } }),
      ]);
      expect(fields()).toEqual(parent);
      expect([...childKeys.values()].flat()).not.toContain(parent.prompt_cache_key);
    });
    const original = childKeys.get("parent:subagent:child-1")!;
    expect(original).toHaveLength(2);
    expect(original[0]).toBe(original[1]);
    expect(childKeys.get("parent:subagent:child-2")![0]).not.toBe(original[0]);
  });

  it("skips duplicate normalized reads, permits a narrower read, and bounds output", async () => {
    vi.mocked(runToolCall).mockResolvedValue({ ok: true, output: "x".repeat(50_000) });
    vi.mocked(streamWithProvider)
      .mockResolvedValueOnce(completion("", [call("fs.read", { path: "src/example.ts" }, "original")]))
      .mockResolvedValueOnce(completion("", [call("fs.read", { path: "./src/../src/example.ts" }, "repeat")]))
      .mockResolvedValueOnce(completion("", [call("fs.read", { path: "src/example.ts", limit: 5 }, "narrow")]))
      .mockResolvedValueOnce(completion());
    await expect(runSubagent(input)).resolves.toBe(REPORT);
    expect(runToolCall).toHaveBeenCalledTimes(2);
    const results = vi.mocked(streamWithProvider).mock.calls[3]![0].messages.filter((message) => message.role === "tool");
    expect(results.map((message) => message.ok)).toEqual([true, true, true]);
    expect(results[1]!.content).toContain("Reused earlier read; not run again");
    expect(results.every((message) => message.content.length <= 12_000)).toBe(true);
  });

  it.each([true, false])("allows sustained useful research without changing the request prefix: native=%s", async (native) => {
    vi.mocked(resolveToolDialect).mockReturnValue(native ? "openai" : "none");
    vi.mocked(runToolCall).mockResolvedValue({ ok: true, output: "(no output)" });
    let round = 0;
    vi.mocked(streamWithProvider).mockImplementation(async () => {
      if (++round === 41) return completion();
      const tool = call("web.search", { query: `scope ${round}` }, `call-${round}`);
      return toolReply(native, [tool]);
    });
    await expect(runSubagent(input)).resolves.toBe(REPORT);
    expect(runToolCall).toHaveBeenCalledTimes(40);
    const requests = vi.mocked(streamWithProvider).mock.calls.map(([request]) => request);
    expect(requests).toHaveLength(41);
    expect(requests.at(-1)?.toolChoice).toBe(native ? "auto" : undefined);
    expect(requests.at(-1)?.messages.slice(0, 2)).toEqual(requests[0]?.messages);
  });

  it("reuses grep hits and points at the file instead of searching again", async () => {
    const hits = ["src/example.ts:1: contextUsage", "src/example.ts:2: context_usage"];
    const command = "grep -Ern 'contextUsage|context_usage' src | head";
    const commands = [command, command.replace("-Ern", "-Enr"), `${command} -30`];
    vi.mocked(runToolCall).mockResolvedValueOnce({ ok: true, output: hits.join("\n") })
      .mockResolvedValueOnce({ ok: true, output: [hits[1], hits[0], hits[1]].join("\n") })
      .mockResolvedValueOnce({ ok: true, output: "1: const contextUsage = 10" });
    for (const [i, cmd] of commands.entries()) {
      vi.mocked(streamWithProvider).mockResolvedValueOnce(completion("", [call("shell.exec", { command: cmd }, `s-${i}`)]));
    }
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion("", [call("fs.read", { path: "src/example.ts", offset: 1, limit: 5 })]))
      .mockResolvedValueOnce(completion());
    await expect(runSubagent(input)).resolves.toBe(REPORT);
    expect(runToolCall).toHaveBeenCalledTimes(3);
    const results = vi.mocked(streamWithProvider).mock.calls.at(-1)![0].messages.filter((message) => message.role === "tool");
    expect(results[1]).toMatchObject({ ok: true, content: expect.stringContaining("src/example.ts:1") });
    expect(results[2]!.content).toMatch(/read.*match/i);
    expect(results[3]!.content).toContain("const contextUsage");
  });

  it("gives the parent a decision only after six entirely cached rounds", async () => {
    const tool = call("shell.exec", { command: "rg -n context src" });
    vi.mocked(streamWithProvider).mockResolvedValue(completion("", [tool]));
    await expect(runSubagent(input)).resolves.toMatchObject({ status: "paused", reason: "duplicate_reads", toolCalls: 1 });
    expect(runToolCall).toHaveBeenCalledOnce();
    expect(streamWithProvider).toHaveBeenCalledTimes(7);
  });

  it("resets model-only repair on a usable tool result, including a cache hit", async () => {
    const lookup = completion("", [call("shell.exec", { command: "rg -n answer src" })]);
    const invalid = Array.from({ length: 5 }, () => completion("Not a report."));
    const replies = [lookup, ...invalid, lookup, ...invalid];
    vi.mocked(streamWithProvider).mockImplementation(async () => replies.shift() ?? completion());
    await expect(runSubagent(input)).resolves.toBe(REPORT);
    expect(runToolCall).toHaveBeenCalledOnce();
    expect(streamWithProvider).toHaveBeenCalledTimes(13);
  });

  it("does not count a different grep expression returning only known locations as new evidence", async () => {
    let round = 0;
    vi.mocked(streamWithProvider).mockImplementation(async () => {
      if (++round > 7) return completion();
      return completion("", [call("shell.exec", { command: `grep -rn context src --include=*.ts | head -${round}` })]);
    });
    await expect(runSubagent(input)).resolves.toMatchObject({ status: "paused", reason: "duplicate_reads", toolCalls: 7 });
    expect(streamWithProvider).toHaveBeenCalledTimes(7);
    expect(runToolCall).toHaveBeenCalledTimes(7);
  });

  it("finishes a large native batch without cutting off its tool ids", async () => {
    const calls = Array.from({ length: 36 }, (_, index) => call("web.search", { query: `query ${index}` }, `call-${index}`));
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion("", calls)).mockResolvedValueOnce(completion());
    await expect(runSubagent(input)).resolves.toBe(REPORT);
    expect(runToolCall).toHaveBeenCalledTimes(36);
    const next = vi.mocked(streamWithProvider).mock.calls[1]![0];
    expect(next.toolChoice).toBe("auto");
    expect(next.messages.flatMap((message) => message.toolCallId ?? [])).toEqual(calls.map((tool) => tool.id));
  });

  it.each([true, false])("pauses after 150 dispatches, not cached reads, and resumes only with direction: native=%s", async (native) => {
    vi.mocked(resolveToolDialect).mockReturnValue(native ? "openai" : "none");
    vi.mocked(runToolCall).mockImplementation(async ({ args }) => ({ ok: true, output: `Found ${args.query}` }));
    const stream = vi.mocked(streamWithProvider);
    for (let first = 0; first < 149; first += 5) {
      stream.mockResolvedValueOnce(toolReply(native, searchBatch(first, Math.min(5, 149 - first))));
    }
    const [cached] = searchBatch(148, 1);
    stream.mockResolvedValueOnce(toolReply(native, [{ ...cached!, id: "reuse" }, ...searchBatch(149, 2)])).mockResolvedValue(completion());
    await expect(runSubagent(input)).resolves.toMatchObject({
      status: "paused", reason: "tool_calls", toolCalls: 150,
      recentCalls: [expect.stringContaining('"scope 148"'), expect.stringContaining('"scope 149"')],
    });
    expect(runToolCall).toHaveBeenCalledTimes(150);
    expect(stream).toHaveBeenCalledTimes(31);
    const saved = checkpoint!;
    expect(saved.pending).toBeUndefined();
    const results = saved.messages.slice(-3);
    expect(results[0]?.content).toContain("Reused earlier read");
    expect(results[1]?.content).toContain("Found scope 149");
    expect(results[2]?.content).toContain("Paused without a result");
    if (native) expect(results[2]).toMatchObject({ toolCallId: "search-150", ok: false });
    const followup = { prompt: "Check only scope 151 and report." };
    stream.mockResolvedValueOnce(toolReply(native, searchBatch(151, 1)));
    await expect(runSubagent({ ...input, run: { ...input.run, attempt: 2 }, checkpoint: saved, followup })).resolves.toBe(REPORT);
    expect(runToolCall).toHaveBeenCalledTimes(151);
    expect(vi.mocked(runToolCall).mock.lastCall?.[0].args.query).toBe("scope 151");
    const requests = stream.mock.calls;
    const resumed = requests[31]![0];
    expect(resumed.messages.slice(0, -1)).toEqual(saved.messages);
    expect(resumed.messages.at(-1)?.content).toContain(followup.prompt);
    expect(resumed.tools).toEqual(requests[0]![0].tools);
  });

  it("pauses before another model round when the final dispatched tool returns an error", async () => {
    vi.mocked(runToolCall).mockImplementation(async ({ args }) => args.query === "scope 149"
      ? { ok: false, output: "Search unavailable" }
      : { ok: true, output: `Found ${args.query}` });
    vi.mocked(streamWithProvider).mockResolvedValueOnce(toolReply(true, searchBatch(0, 150))).mockResolvedValue(completion());
    await expect(runSubagent(input)).resolves.toMatchObject({ status: "paused", reason: "tool_calls", toolCalls: 150 });
    expect(runToolCall).toHaveBeenCalledTimes(150);
    expect(streamWithProvider).toHaveBeenCalledOnce();
    expect(checkpoint?.messages.at(-1)).toMatchObject({ toolCallId: "search-149", ok: false, content: "Error: Search unavailable" });
  });

  it("counts a tool from before compaction toward the same call checkpoint", async () => {
    vi.mocked(effectiveContextWindowTokens).mockReturnValue(8192);
    vi.mocked(runToolCall).mockResolvedValueOnce({ ok: true, output: "x".repeat(12_000) });
    vi.mocked(streamWithProvider)
      .mockResolvedValueOnce(toolReply(true, searchBatch(0, 1)))
      .mockImplementationOnce(async (request) => {
        expect(isCompacting(request)).toBe(true);
        vi.mocked(effectiveContextWindowTokens).mockReturnValue(128_000);
        return completion(REPORT.replace("Status: complete", "Status: partial"));
      })
      .mockResolvedValueOnce(toolReply(true, searchBatch(1, 150)))
      .mockResolvedValue(completion());
    await expect(runSubagent(input)).resolves.toMatchObject({ status: "paused", reason: "tool_calls", toolCalls: 150 });
    expect(runToolCall).toHaveBeenCalledTimes(150);
    expect(streamWithProvider).toHaveBeenCalledTimes(3);
    expect(checkpoint?.messages.at(-1)).toMatchObject({ toolCallId: "search-150", ok: false });
  });

  it("refuses additional tools when report context is all that remains", async () => {
    vi.mocked(effectiveContextWindowTokens).mockReturnValue(8192);
    vi.mocked(runToolCall).mockResolvedValue({ ok: true, output: "x".repeat(12_000) });
    let round = 0;
    vi.mocked(streamWithProvider).mockImplementation(async () => completion("", [call("web.search", { query: `query ${++round}` }, `call-${round}`)]));
    await expect(runSubagent(input)).resolves.toMatchObject({ status: "paused", reason: "invalid_replies" });
    const requests = vi.mocked(streamWithProvider).mock.calls.map(([request]) => request);
    const reportRequest = requests.find(isCompacting)!;
    const compacting = requests.slice(requests.indexOf(reportRequest));
    expect(compacting.slice(0, 2).map((request) => [request.toolChoice, request.parallelToolCalls])).toEqual([["auto", true], ["auto", true]]);
    expect(compacting.length).toBeGreaterThan(2);
    expect(compacting.slice(2).every((request) => request.tools === undefined && request.toolChoice === undefined)).toBe(true);
    expect(vi.mocked(runToolCall).mock.calls.length).toBe(reportRequest.messages.filter((message) => message.role === "tool" && message.ok).length);
    expect(input.emit).not.toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("did not complete") }));
  });

  it.each([undefined, { prompt: "Verify the consumer only" }])("compacts and continues unfinished research with follow-up %j", async (followup) => {
    let round = 0;
    let compacted = false;
    vi.mocked(effectiveContextWindowTokens).mockReturnValue(32_768);
    vi.mocked(runToolCall).mockImplementation(async ({ args }) => ({ ok: true, output: `${args.query} ${"x".repeat(11_980)}` }));
    vi.mocked(streamWithProvider).mockImplementation(async (request) => {
      if (isCompacting(request)) {
        compacted = true;
        return completion(REPORT.replace("Status: complete", "Status: partial"));
      }
      if (compacted) return completion();
      return completion("", [call("web.search", { query: `query ${++round}` }, `call-${round}`)]);
    });
    const report = await runSubagent({ ...input, run: { ...input.run, followup } });
    expect(report).toBe(REPORT);
    expect(compacted).toBe(true);
    expect(round).toBeGreaterThan(1);
    const requests = vi.mocked(streamWithProvider).mock.calls.map(([request]) => request);
    const resumed = requests.at(-1)!;
    expect(resumed.messages.slice(0, 2)).toEqual(requests[0]!.messages.slice(0, 2));
    expect(resumed.messages[2]!.content).toContain("src/example.ts:1");
    const tail = resumed.messages.filter(message => message.role === "tool");
    expect(tail).toHaveLength(1);
    expect(tail[0]!.content).toContain(`query ${round}`);
    expect(resumed.messages.some(message => message.toolCalls?.some(call => call.id === tail[0]!.toolCallId))).toBe(true);
    if (followup) expect(resumed.messages.filter(message => message.content.includes(followup.prompt))).toHaveLength(1);
    expect(resumed.tools).toBe(requests[0]!.tools);
    expect(requests.find(isCompacting)?.toolChoice).toBe("auto");
    expect(resumed.toolChoice).toBe("auto");
    for (const request of requests) {
      expect(estimateMessagesTokens(request.messages) + estimateToolSchemaTokens(request.tools) + request.maxTokens!).toBeLessThan(32_768);
    }
  });

  it.each([8192, 16_384])("admits an initial file read with a %i-token context window", async (contextLimit) => {
    vi.mocked(effectiveContextWindowTokens).mockReturnValue(contextLimit);
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion("", [call("fs.read", { path: "src/example.ts" })])).mockResolvedValueOnce(completion());
    expect(await runSubagent(input)).toMatch(/^Status: (?:complete|partial)\n## Findings/);
    expect(runToolCall).toHaveBeenCalledOnce();
    expect(vi.mocked(runToolCall).mock.calls[0]?.[0].name).toBe("fs.read");
    expect(vi.mocked(streamWithProvider).mock.calls[0]?.[0].toolChoice).toBe("auto");
    for (const [request] of vi.mocked(streamWithProvider).mock.calls) {
      expect(estimateMessagesTokens(request.messages) + estimateToolSchemaTokens(request.tools) + request.maxTokens!).toBeLessThan(contextLimit);
    }
  });

  it("enforces the model context limit before dispatch", async () => {
    vi.mocked(effectiveContextWindowTokens).mockReturnValue(10_000);
    await expect(runSubagent({ ...input, run: { ...input.run, context: "x".repeat(40_000) } })).rejects.toThrow("context budget");
    expect(streamWithProvider).not.toHaveBeenCalled();
  });

  it.each(["resolve", "reject"])("waits for the stopped provider to %s before releasing the worker", async (outcome) => {
    const stop = new AbortController();
    let dispatch!: () => void;
    let resolveProvider!: (result: CompletionResult) => void;
    let rejectProvider!: (error: Error) => void;
    let lateDelta!: (text: string) => void;
    const started = new Promise<void>((resolve) => { dispatch = resolve; });
    const provider = new Promise<CompletionResult>((resolve, reject) => {
      resolveProvider = resolve;
      rejectProvider = reject;
    });
    vi.mocked(streamWithProvider).mockImplementation(async (_request, onToken) => {
      lateDelta = onToken;
      dispatch();
      return provider;
    });
    const pending = runSubagent({ ...input, signal: stop.signal });
    const settled = vi.fn();
    void pending.then(settled, settled);
    const assertion = expect(pending).rejects.toThrow("stop requested");
    await started;
    stop.abort(new Error("stop requested"));
    lateDelta("late provider output");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).not.toHaveBeenCalled();
    expect(input.emit).not.toHaveBeenCalled();
    if (outcome === "resolve") resolveProvider(completion("", [call("fs.read", { path: "src/example.ts" })]));
    else rejectProvider(new Error("provider stopped"));
    await assertion;
    expect(settled).toHaveBeenCalledOnce();
    expect(runToolCall).not.toHaveBeenCalled();
    expect(streamWithProvider).toHaveBeenCalledOnce();
    expect(input.emit).toHaveBeenCalledWith(expect.objectContaining({ kind: "notice", text: expect.stringContaining("stop requested") }));
  });

  it("keeps streaming beyond both old deadlines without leaking a timeout", async () => {
    vi.useFakeTimers();
    vi.mocked(streamWithProvider).mockImplementationOnce(async (_request, onToken) => {
      for (const token of ["Status: ", "complete\n"]) {
        await vi.advanceTimersByTimeAsync(WORKER_IDLE_MS - 1);
        onToken(token);
      }
      return completion();
    });
    await expect(runSubagent(input)).resolves.toBe(REPORT);
    expect(streamWithProvider).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("pauses after a full idle interval even when the provider ignores abort", async () => {
    vi.useFakeTimers();
    let dispatch!: () => void;
    const started = new Promise<void>((resolve) => { dispatch = resolve; });
    vi.mocked(streamWithProvider).mockImplementation(() => {
      dispatch();
      return new Promise<CompletionResult>(() => {});
    });
    const outcome = runSubagent(input);
    await started;
    await vi.advanceTimersByTimeAsync(WORKER_IDLE_MS - 1);
    const request = vi.mocked(streamWithProvider).mock.calls[0]![0];
    expect(request.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toEqual({ status: "paused", reason: "idle", elapsedMs: WORKER_IDLE_MS, toolCalls: 0, recentCalls: [] });
    expect(request.signal?.aborted).toBe(true);
    expect(streamWithProvider).toHaveBeenCalledOnce();
    expect(runToolCall).not.toHaveBeenCalled();
  });

  it("does not mark an overdue model result complete before the timer callback", async () => {
    vi.useFakeTimers();
    vi.mocked(streamWithProvider).mockImplementationOnce(async (_request, onToken) => {
      vi.setSystemTime(Date.now() + 999);
      onToken("Status: ");
      vi.setSystemTime(Date.now() + 1);
      return completion();
    });
    const run = { ...input.run, maxRuntimeMs: 1000 };
    await expect(runSubagent({ ...input, run })).resolves.toMatchObject({ status: "paused", reason: "time", toolCalls: 0 });
    expect(checkpoint?.finished).not.toBe(true);
    expect(streamWithProvider).toHaveBeenCalledOnce();
  });

  it("appends only the parent direction to a timed-out request on the same route and cache key", async () => {
    vi.useFakeTimers();
    let arrived!: () => void;
    const waiting = new Promise<void>((resolve) => { arrived = resolve; });
    const keys: (string | undefined)[] = [];
    vi.mocked(streamWithProvider).mockImplementation(async (request) => {
      keys.push(cachePolicyFields({ ...request, policy: { kind: "affinity-key", affinityField: "prompt_cache_key" } }).prompt_cache_key);
      if (keys.length === 1) return completion("", [call("fs.read", { path: "src/example.ts" })]);
      if (keys.length > 2) return completion();
      arrived();
      return new Promise<CompletionResult>(() => {});
    });
    const work = runSubagent(input);
    await waiting;
    await vi.advanceTimersByTimeAsync(WORKER_IDLE_MS);
    await expect(work).resolves.toMatchObject({ status: "paused", toolCalls: 1 });
    await vi.advanceTimersByTimeAsync(WORKER_IDLE_MS);
    expect(streamWithProvider).toHaveBeenCalledTimes(2);
    const prompt = "Verify only the unresolved export and report now.";
    const modelChain = [{ provider: "openai" as const, model: "other" }, { provider: "openai" as const, model: "gpt-4.1" }];
    await expect(runSubagent({ ...input, modelChain, checkpoint, followup: { prompt }, run: { ...input.run, attempt: 2, followup: { prompt } } })).resolves.toBe(REPORT);
    const [, prior, next] = vi.mocked(streamWithProvider).mock.calls.map(([request]) => request);
    expect(next!.messages.slice(0, -1)).toEqual(prior!.messages);
    expect(next!.messages.at(-1)?.content).toContain(prompt);
    expect(next!.model).toBe(prior!.model);
    expect(next!.tools).toEqual(prior!.tools);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toBeTruthy();
    expect(runToolCall).toHaveBeenCalledOnce();
  });

  it("resumes on the active fallback route when its first request timed out", async () => {
    vi.useFakeTimers();
    const routes = [{ provider: "openai" as const, model: "gpt-4.1" }, { provider: "anthropic" as const, model: "alternate" }];
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    vi.mocked(resolveToolDialect).mockImplementation((provider) => provider === "openai" ? "openai" : "none");
    vi.mocked(streamWithProvider).mockImplementation(async (request) => {
      if (request.provider === "openai") throw new Error("provider timeout");
      entered();
      return new Promise<CompletionResult>(() => {});
    });
    const work = runSubagent({ ...input, modelChain: routes });
    await started;
    await vi.advanceTimersByTimeAsync(WORKER_IDLE_MS);
    await expect(work).resolves.toMatchObject({ status: "paused", reason: "idle" });
    expect(checkpoint).toMatchObject({ route: routes[1], nativeTools: false });
    const prior = vi.mocked(streamWithProvider).mock.calls.at(-1)![0];
    vi.mocked(streamWithProvider).mockImplementation(async (request) => ({ ...completion(), provider: request.provider!, model: request.model! }));
    await expect(runSubagent({ ...input, checkpoint, modelChain: routes, followup: { prompt: "Report the export only." } })).resolves.toBe(REPORT);
    const next = vi.mocked(streamWithProvider).mock.calls.at(-1)![0];
    expect(next.provider).toBe(prior.provider);
    expect(next.messages.slice(0, -1)).toEqual(prior.messages);
  });

  it("aborts a slow tool and seals outstanding calls without running the rest of its batch", async () => {
    vi.useFakeTimers();
    let dispatch!: () => void;
    let release!: (result: ToolResult) => void;
    const started = new Promise<void>((resolve) => { dispatch = resolve; });
    const blocked = new Promise<ToolResult>((resolve) => { release = resolve; });
    vi.mocked(runToolCall).mockResolvedValueOnce({ ok: true, output: "src/example.ts:1 settled evidence" })
      .mockImplementationOnce(() => { dispatch(); return blocked; });
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion("", [
      call("fs.read", { path: "src/example.ts" }, "settled"), call("fs.read", { path: "src" }, "slow"), call("fs.read", { path: "." }, "never"),
    ])).mockResolvedValueOnce(completion());
    const pending = runSubagent(input);
    await started;
    await vi.advanceTimersByTimeAsync(WORKER_IDLE_MS);
    await expect(pending).resolves.toMatchObject({ status: "paused", reason: "idle", toolCalls: 2, recentCalls: [expect.stringContaining("src/example.ts"), expect.stringContaining('"src"')] });
    expect(streamWithProvider).toHaveBeenCalledOnce();
    expect(checkpoint?.pending).toBeUndefined();
    expect(checkpoint?.messages.filter((message) => message.role === "tool").map((message) => [message.toolCallId, message.ok])).toEqual([["settled", true], ["slow", false], ["never", false]]);
    expect(vi.mocked(runToolCall).mock.calls[1]![1]?.signal?.aborted).toBe(true);
    expect(runToolCall).toHaveBeenCalledTimes(2);
    vi.mocked(input.emit).mockClear();
    release({ ok: true, output: "late result" });
    await vi.advanceTimersByTimeAsync(0);
    expect(input.emit).not.toHaveBeenCalled();
  });

  it("does not request a report after a last tool uses the remaining time", async () => {
    vi.useFakeTimers();
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion("", [call("fs.read", { path: "src" })])).mockResolvedValue(completion());
    vi.mocked(runToolCall).mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + WORKER_IDLE_MS);
      return { ok: true, output: "example.ts" };
    });
    await expect(runSubagent(input)).resolves.toMatchObject({ status: "paused", reason: "idle", toolCalls: 1 });
    expect(streamWithProvider).toHaveBeenCalledOnce();
    expect(checkpoint?.messages.at(-1)).toMatchObject({ role: "tool", ok: true });
  });

  it("does not dispatch another batch item if the deadline timer has not yet run", async () => {
    vi.useFakeTimers();
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion("", [
      call("fs.read", { path: "src" }, "first"), call("fs.read", { path: "src/example.ts" }, "second"),
    ]));
    vi.mocked(runToolCall).mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + WORKER_IDLE_MS);
      return { ok: true, output: "example.ts" };
    });
    await expect(runSubagent(input)).resolves.toMatchObject({ status: "paused", reason: "idle", toolCalls: 1 });
    expect(runToolCall).toHaveBeenCalledOnce();
    expect(checkpoint?.messages.at(-1)).toMatchObject({ toolCallId: "second", ok: false });
  });

  it("finishes a parent stop after the grace period without opening a report round", async () => {
    vi.useFakeTimers();
    const stop = new AbortController();
    let dispatch!: () => void;
    const started = new Promise<void>((resolve) => { dispatch = resolve; });
    vi.mocked(streamWithProvider).mockImplementation(() => {
      dispatch();
      return new Promise<CompletionResult>(() => {});
    });
    const outcome = runSubagent({ ...input, signal: stop.signal }).catch((error: unknown) => error);
    await started;
    stop.abort(new Error("stop requested"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await outcome).toMatchObject({ message: "stop requested" });
    expect(streamWithProvider).toHaveBeenCalledOnce();
    expect(runToolCall).not.toHaveBeenCalled();
  });

  it("waits for a stopped registry call and suppresses its result and subsequent tools", async () => {
    const stop = new AbortController();
    let dispatch!: () => void;
    let resolveTool!: (result: ToolResult) => void;
    const started = new Promise<void>((resolve) => { dispatch = resolve; });
    const tool = new Promise<ToolResult>((resolve) => { resolveTool = resolve; });
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion("", [
      call("fs.read", { path: "src/example.ts" }, "first"),
      call("fs.read", { path: "src" }, "second"),
    ]));
    vi.mocked(runToolCall).mockImplementation(async () => {
      dispatch();
      return tool;
    });
    const pending = runSubagent({ ...input, signal: stop.signal });
    const settled = vi.fn();
    void pending.then(settled, settled);
    const assertion = expect(pending).rejects.toThrow("stop requested");
    await started;
    vi.mocked(input.emit).mockClear();
    stop.abort(new Error("stop requested"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).not.toHaveBeenCalled();
    expect(input.emit).not.toHaveBeenCalled();
    resolveTool({ ok: true, output: "late tool result" });
    await assertion;
    expect(runToolCall).toHaveBeenCalledOnce();
    expect(streamWithProvider).toHaveBeenCalledOnce();
    expect(input.emit).toHaveBeenCalledOnce();
    expect(input.emit).toHaveBeenCalledWith(expect.objectContaining({ kind: "notice", text: expect.stringContaining("stop requested") }));
  });

  it.each(["Done", "I will investigate next"])("repairs a non-final response: %s", async (text) => {
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion(text)).mockResolvedValueOnce(completion());
    await expect(runSubagent(input)).resolves.toBe(REPORT);
    expect(streamWithProvider).toHaveBeenCalledTimes(2);
    expect(vi.mocked(streamWithProvider).mock.calls[1]?.[0]).toMatchObject({ toolChoice: "auto" });
  });

  it("resets consecutive model-only repairs on real work, including empty results", async () => {
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < 5; i++) vi.mocked(streamWithProvider).mockResolvedValueOnce(completion("I still need evidence"));
      vi.mocked(streamWithProvider).mockResolvedValueOnce(completion("", [call("web.search", { query: `scope ${pass}` })]));
    }
    vi.mocked(runToolCall).mockResolvedValue({ ok: false, exitCode: 1, output: "(no output)" });
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion());
    await expect(runSubagent(input)).resolves.toBe(REPORT);
    expect(streamWithProvider).toHaveBeenCalledTimes(13);
    expect(runToolCall).toHaveBeenCalledTimes(2);
  });

  it("returns a blocked partial report rather than sending the worker back to search", async () => {
    const partial = "Status: partial\n## Findings\nNo matching export in src.\n## Evidence\n`rg -n answer src` returned no matches.\n## Next steps\nAsk for the generated module.\n## Coverage gaps\nGenerated sources are unavailable.";
    vi.mocked(runToolCall).mockResolvedValue({ ok: false, exitCode: 1, output: "" });
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion("", [call("shell.exec", { command: "rg -n answer src" })])).mockResolvedValue(completion(partial));
    await expect(runSubagent(input)).resolves.toBe(partial);
    expect(checkpoint?.finished).toBe(true);
    expect(streamWithProvider).toHaveBeenCalledTimes(2);
    expect(runToolCall).toHaveBeenCalledOnce();
  });

  it.each([
    "I will investigate next",
    REPORT.replace(/src\/example.ts:1/g, "the source file"),
    REPORT.slice(0, REPORT.indexOf("## Coverage gaps")) + "## Coverage gaps!",
  ])("stops repeated invalid reports without exhausting the context", async (text) => {
    vi.mocked(effectiveContextWindowTokens).mockReturnValue(8192);
    vi.mocked(streamWithProvider).mockResolvedValue(completion(text));
    await expect(runSubagent(input)).resolves.toMatchObject({ status: "paused", reason: "invalid_replies", toolCalls: 0 });
    expect(streamWithProvider).toHaveBeenCalledTimes(6);
    expect(checkpoint?.finished).not.toBe(true);
  });

  it("repairs truncated output without executing incomplete tool calls", async () => {
    vi.mocked(streamWithProvider).mockResolvedValueOnce({
      ...completion("Incomplete tool response", [call("fs.read", { path: "src/example.ts" })]), finishReason: "length",
    }).mockResolvedValueOnce(completion());
    await expect(runSubagent(input)).resolves.toBe(REPORT);
    expect(runToolCall).not.toHaveBeenCalled();
    const request = vi.mocked(streamWithProvider).mock.calls[1]![0];
    expect(request.toolChoice).toBe("auto");
    expect(request.messages.some((message) => message.toolCalls?.length)).toBe(false);
  });

  it("does not retry router errors or accept fallback routes", async () => {
    vi.mocked(streamWithProvider).mockRejectedValueOnce(new Error("provider unavailable"));
    await expect(runSubagent(input)).rejects.toThrow("provider unavailable");
    expect(streamWithProvider).toHaveBeenCalledOnce();
    vi.mocked(streamWithProvider).mockResolvedValueOnce({ ...completion(), provider: "anthropic" });
    await expect(runSubagent(input)).rejects.toThrow("route changed");
  });

  it("resumes provider errors from exact completed messages, native reasoning and stable affinity", async () => {
    const reasoningBlock = { text: "private replay-only reasoning" };
    const reasoningArtifacts = [createReasoningArtifact({
      kind: "plaintext", raw: "private replay artifact",
      provenance: { provider: "openai", model: "gpt-4.1", dialect: "openai-compatible" },
      replay: { scope: "tool-turn", persistence: "tool-turn" },
    })];
    const repeated = call("fs.read", { path: "src/example.ts" }, "native-evidence");
    const affinities: (string | undefined)[] = [];
    let round = 0;
    vi.mocked(streamWithProvider).mockImplementation(async (_request, onToken) => {
      affinities.push(currentSessionAffinity());
      round += 1;
      if (round === 1) return { ...completion("Inspecting", [repeated]), reasoningBlock, reasoningArtifacts };
      if (round === 2) {
        onToken("interrupted provider delta");
        throw new Error("Temporary provider outage");
      }
      return round === 3 ? completion("", [repeated]) : completion();
    });
    await expect(runSubagent(input)).rejects.toThrow("Temporary provider outage");
    expect(streamWithProvider).toHaveBeenCalledTimes(2);
    const failedRequest = requestPrefix(vi.mocked(streamWithProvider).mock.calls[1]![0]);
    expect(checkpoint?.messages).toEqual(failedRequest.messages);
    expect(checkpoint?.messages.filter((message) => message.role === "tool")).toHaveLength(1);
    expect(checkpoint?.messages[2]).toMatchObject({ reasoningBlock, reasoningArtifacts });
    expect(JSON.stringify(checkpoint)).not.toContain("interrupted provider delta");
    await expect(runSubagent({ ...input, checkpoint, run: { ...input.run, attempt: 2 } })).resolves.toBe(REPORT);
    const resumed = vi.mocked(streamWithProvider).mock.calls[2]![0];
    expect(resumed.messages).toEqual(failedRequest.messages);
    expect(resumed.tools).toEqual(failedRequest.tools);
    expect(new Set(affinities).size).toBe(1);
    expect(runToolCall).toHaveBeenCalledOnce();
    expect(checkpoint?.finished).toBe(true);
  });

  it("resumes an interrupted batch at the first unsettled tool, without replaying completed evidence", async () => {
    const stop = new AbortController();
    let dispatch!: () => void;
    let release!: (result: ToolResult) => void;
    const started = new Promise<void>((resolve) => { dispatch = resolve; });
    const tool = new Promise<ToolResult>((resolve) => { release = resolve; });
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion("", [
      call("fs.read", { path: "src/example.ts" }, "first"),
      call("fs.read", { path: "src" }, "second"),
      call("web.search", { query: "public documentation" }, "third"),
    ])).mockResolvedValueOnce(completion());
    vi.mocked(runToolCall).mockResolvedValueOnce({ ok: true, output: "completed first evidence" }).mockImplementationOnce(async () => {
      dispatch();
      return tool;
    });
    const pending = runSubagent({ ...input, signal: stop.signal });
    const assertion = expect(pending).rejects.toThrow("stop requested");
    await started;
    expect(checkpoint?.pending?.next).toBe(1);
    const beforeStop = structuredClone(checkpoint!);
    stop.abort(new Error("stop requested"));
    release({ ok: true, output: "unsettled second evidence" });
    await assertion;
    expect(checkpoint).toEqual(beforeStop);
    vi.mocked(runToolCall).mockResolvedValue({ ok: true, output: "resumed evidence" });
    await expect(runSubagent({ ...input, checkpoint, run: { ...input.run, attempt: 2 } })).resolves.toBe(REPORT);
    expect(vi.mocked(runToolCall).mock.calls.map(([call]) => call.name)).toEqual(["fs.read", "fs.read", "fs.read", "web.search"]);
    const resumed = vi.mocked(streamWithProvider).mock.calls[1]![0];
    expect(resumed.messages.slice(0, beforeStop.messages.length)).toEqual(beforeStop.messages);
    expect(resumed.messages.filter((message) => message.role === "tool").map((message) => message.toolCallId)).toEqual(["first", "second", "third"]);
    expect(JSON.stringify(resumed.messages)).not.toContain("unsettled second evidence");
    expect(checkpoint?.pending).toBeUndefined();
  });

  it.each([true, false])("pins the original tool protocol during exact recovery: native=%s", async (native) => {
    vi.mocked(resolveToolDialect).mockReturnValue(native ? "openai" : "none");
    vi.mocked(streamWithProvider).mockResolvedValueOnce(native
      ? completion("", [call("fs.read", { path: "src/example.ts" })])
      : completion('```tool\n{"name":"fs.read","args":{"path":"src/example.ts"}}\n```'))
      .mockRejectedValueOnce(new Error("Temporary provider outage"))
      .mockResolvedValueOnce(completion());
    await expect(runSubagent(input)).rejects.toThrow("Temporary provider outage");
    const original = requestPrefix(vi.mocked(streamWithProvider).mock.calls[1]![0]);
    vi.mocked(resolveToolDialect).mockReturnValue(native ? "none" : "openai");
    await expect(runSubagent({ ...input, checkpoint, run: { ...input.run, attempt: 2 } })).resolves.toBe(REPORT);
    const resumed = vi.mocked(streamWithProvider).mock.calls[2]![0];
    expect(resumed.messages).toEqual(original.messages);
    expect(resumed.tools).toEqual(original.tools);
    expect(resumed.toolChoice).toBe(original.toolChoice);
    expect(runToolCall).toHaveBeenCalledOnce();
  });

  it("retains context-triggered synthesis across a transient provider error", async () => {
    vi.mocked(effectiveContextWindowTokens).mockReturnValue(8192);
    vi.mocked(runToolCall).mockResolvedValue({ ok: true, output: "x".repeat(12_000) });
    let synthesis = 0;
    vi.mocked(streamWithProvider).mockImplementation(async (request) => {
      if (!isCompacting(request)) return completion("", [call("fs.read", { path: "src/example.ts" })]);
      if (++synthesis === 1) return completion("Still investigating");
      throw new Error("Temporary provider outage");
    });
    await expect(runSubagent(input)).rejects.toThrow("Temporary provider outage");
    const previous = structuredClone(checkpoint!);
    expect(previous.reportReason).toBe("model context window requires compaction");
    vi.mocked(streamWithProvider).mockResolvedValue(completion());
    const report = await runSubagent({ ...input, checkpoint, run: { ...input.run, attempt: 2 } });
    expect(report).toBe(REPORT);
    const calls = vi.mocked(streamWithProvider).mock.calls;
    expect(calls.at(-2)![0].messages).toEqual(previous.messages);
    expect(calls.at(-2)![0].toolChoice).toBe("auto");
    expect(calls.at(-1)![0].toolChoice).toBe("auto");
    expect(calls.at(-1)![0].messages[2]?.compaction).toBeDefined();
  });

  it("continues an explicitly restarted completed report from its retained evidence", async () => {
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion()).mockResolvedValueOnce(completion());
    await runSubagent(input);
    const previous = structuredClone(checkpoint!);
    await expect(runSubagent({ ...input, checkpoint, run: { ...input.run, attempt: 2 } })).resolves.toBe(REPORT);
    const resumed = vi.mocked(streamWithProvider).mock.calls[1]![0];
    expect(resumed.messages.slice(0, previous.messages.length)).toEqual(previous.messages);
    expect(resumed.messages.at(-1)?.content).toContain("parent explicitly restarted");
    expect(resumed.toolChoice).toBe("auto");
    expect(checkpoint?.finished).toBe(true);
  });

  it("appends a completed child's follow-up without changing its cached prefix", async () => {
    vi.mocked(streamWithProvider).mockResolvedValue(completion());
    await runSubagent(input);
    const previous = structuredClone(checkpoint!);
    const followup = { prompt: "Inspect only the answer consumer", context: "Do not repeat the export investigation" };
    await runSubagent({ ...input, checkpoint: previous, followup, run: { ...input.run, attempt: 2, followup } });
    const resumed = vi.mocked(streamWithProvider).mock.calls[1]![0];
    expect(resumed.messages.slice(0, previous.messages.length)).toEqual(previous.messages);
    expect(resumed.messages.at(-1)!.content).toContain(JSON.stringify(followup));
    expect(checkpoint?.pendingFollowup).toBeUndefined();
  });

  it("retains pending follow-ups across cancellation and inserts them after native tool results", async () => {
    const stop = new AbortController();
    const followup = { prompt: "Check the documented answer contract next" };
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion());
    await runSubagent(input);
    const pendingCall = call("fs.read", { path: "src/example.ts" });
    const previous: SubagentCheckpoint = {
      messages: [...checkpoint!.messages.slice(0, 2), { role: "assistant", content: "", toolCalls: [pendingCall] }],
      nativeTools: true, pending: { calls: [pendingCall], native: true, next: 0 },
      pendingFollowup: followup,
    };
    vi.mocked(runToolCall).mockImplementationOnce(async () => {
      stop.abort(new Error("Interrupted follow-up"));
      return { ok: true, output: "discarded" };
    });
    await expect(runSubagent({ ...input, checkpoint: previous, signal: stop.signal })).rejects.toThrow("Interrupted follow-up");
    expect(checkpoint?.pendingFollowup).toEqual(followup);
    expect(checkpoint?.pending?.next).toBe(0);
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion());
    await runSubagent({ ...input, checkpoint, run: { ...input.run, attempt: 2, followup } });
    const resumed = vi.mocked(streamWithProvider).mock.calls.at(-1)![0];
    expect(resumed.messages[3]).toMatchObject({ role: "tool", toolCallId: pendingCall.id });
    expect(resumed.messages[4]).toMatchObject({ role: "user", content: expect.stringContaining(followup.prompt) });
    expect(checkpoint?.pendingFollowup).toBeUndefined();
  });

  it("restores durable follow-up instructions separately from untrusted history", async () => {
    const followup = { prompt: "Verify the consumer", context: "Use the previous export findings" };
    vi.mocked(streamWithProvider).mockResolvedValue(completion());
    await runSubagent({ ...input, run: { ...input.run, attempt: 3, followup, events: [
      { kind: "tool", text: "prior evidence", sequence: 1, timestamp: 1 },
    ] } });
    const messages = vi.mocked(streamWithProvider).mock.calls[0]![0].messages;
    expect(messages[2]!.content).toContain("untrusted prior-attempt history");
    expect(messages[3]!.content).toContain(JSON.stringify(followup));
  });

  it("keeps the queued follow-up goal when a later attempt only updates context", async () => {
    vi.mocked(streamWithProvider).mockResolvedValue(completion());
    await runSubagent(input);
    const followup = { prompt: "Inspect the consumer", context: "The consumer moved to routes.ts" };
    await runSubagent({
      ...input,
      checkpoint: { ...checkpoint!, pendingFollowup: { context: followup.context } },
      run: { ...input.run, attempt: 4, followup },
    });
    const messages = vi.mocked(streamWithProvider).mock.calls.at(-1)![0].messages;
    expect(messages.at(-1)!.content).toContain(JSON.stringify(followup));
  });

  it("does not splice interrupted provider output into an exact stopped-attempt resume", async () => {
    const stop = new AbortController();
    let dispatch!: () => void;
    let release!: (result: CompletionResult) => void;
    const started = new Promise<void>((resolve) => { dispatch = resolve; });
    const provider = new Promise<CompletionResult>((resolve) => { release = resolve; });
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion("", [call("fs.read", { path: "src/example.ts" })]))
      .mockImplementationOnce(async (_request, onToken) => {
        onToken("unfinished provider response");
        dispatch();
        return provider;
      }).mockResolvedValueOnce(completion());
    const pending = runSubagent({ ...input, signal: stop.signal });
    const assertion = expect(pending).rejects.toThrow("stop requested");
    await started;
    const previous = structuredClone(checkpoint!);
    stop.abort(new Error("stop requested"));
    release(completion());
    await assertion;
    expect(checkpoint).toEqual(previous);
    expect(checkpoint?.finished).not.toBe(true);
    await expect(runSubagent({ ...input, checkpoint, run: { ...input.run, attempt: 2 } })).resolves.toBe(REPORT);
    expect(vi.mocked(streamWithProvider).mock.calls[2]![0].messages).toEqual(previous.messages);
    expect(JSON.stringify(previous.messages)).not.toContain("unfinished provider response");
    expect(runToolCall).toHaveBeenCalledOnce();
  });

  it("resumes from stored summary metadata when activity history is unavailable", async () => {
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion());
    await runSubagent({ ...input, run: { ...input.run, attempt: 2, events: [],
      lastKnownSummary: { attempt: 1, status: "completed", report: REPORT } } });
    const messages = vi.mocked(streamWithProvider).mock.calls[0]![0].messages;
    expect(messages[2]!.content).toContain("Stored summary from attempt 1 (completed)");
    expect(messages[2]!.content).toContain("src/example.ts:1");
    expect(runToolCall).not.toHaveBeenCalled();
  });

  it("retains available untrusted history within the provider context when an exact checkpoint is unavailable", async () => {
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion()).mockResolvedValueOnce(completion());
    await runSubagent(input);
    const initial = vi.mocked(streamWithProvider).mock.calls[0]![0];
    const events = Array.from({ length: 12 }, (_, index) => ({
      sequence: index, kind: "tool" as const, timestamp: 1, text: `prior evidence ${index} ${"x".repeat(4000)}`,
    }));
    await runSubagent({ ...input, run: { ...input.run, attempt: 2, recovery: "history", events } });
    const resumed = vi.mocked(streamWithProvider).mock.calls[1]![0];
    expect(resumed.messages.slice(0, 2)).toEqual(initial.messages);
    const history = resumed.messages[2]!.content;
    expect(history).toContain("untrusted prior-attempt history");
    expect(history).toContain("not an exact execution checkpoint");
    expect(history).toContain("prior evidence 11");
    expect(history).not.toContain("prior evidence 0 ");
    expect(history.length).toBeLessThanOrEqual(12_000);
    expect(estimateMessagesTokens(resumed.messages) + estimateToolSchemaTokens(resumed.tools) + resumed.maxTokens!).toBeLessThan(128_000);
    expect(resumed.tools).toEqual(initial.tools);
  });

  it("ignores assistant deltas arriving after the response settled", async () => {
    let lateDelta!: (text: string) => void;
    let lateStatus!: (text: string) => void;
    vi.mocked(streamWithProvider).mockImplementation(async (_request, onToken, options) => {
      lateDelta = onToken;
      lateStatus = options!.onStatus!;
      return completion();
    });
    await runSubagent(input);
    vi.mocked(input.emit).mockClear();
    lateDelta("late provider progress");
    lateStatus("late provider status");
    expect(input.emit).not.toHaveBeenCalled();
  });

  it("uses the provider context window beyond the former research cap", async () => {
    vi.mocked(effectiveContextWindowTokens).mockReturnValue(1_048_576);
    vi.mocked(modelMaxOutputTokens).mockReturnValue(32_768);
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion());
    await expect(runSubagent({
      ...input,
      checkpoint: { nativeTools: true, messages: [
        { role: "system", content: "Research the assigned export contract." },
        { role: "user", content: input.run.prompt },
        { role: "user", content: `Retained evidence: ${"x".repeat(300_000)}` },
      ] },
    })).resolves.toBe(REPORT);
    const request = vi.mocked(streamWithProvider).mock.calls[0]![0];
    expect(estimateMessagesTokens(request.messages)).toBeGreaterThan(65_536);
    expect(isCompacting(request)).toBe(false);
    expect(request.maxTokens).toBe(32_768);
    expect(request.messages.at(-1)!.content).toContain("Retained evidence:");
  });

  it.each([2048, 32_768, undefined])("respects provider output limits without a 4096-token cap: %s", async (outputLimit) => {
    vi.mocked(modelMaxOutputTokens).mockReturnValue(outputLimit);
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion());
    await runSubagent(input);
    const request = vi.mocked(streamWithProvider).mock.calls[0]![0];
    expect(request.maxTokens).toBe(outputLimit ?? 24_576);
    expect(estimateMessagesTokens(request.messages) + estimateToolSchemaTokens(request.tools) + request.maxTokens!).toBeLessThan(128_000);
  });

  it.each(["stop", "length", "tool_calls"] as const)("admits compaction after a response consumes its output allowance: %s", async (finishReason) => {
    const contextLimit = 16_384;
    vi.mocked(effectiveContextWindowTokens).mockReturnValue(contextLimit);
    vi.mocked(modelMaxOutputTokens).mockReturnValue(32_768);
    const partial = REPORT.replace("Status: complete", "Status: partial");
    vi.mocked(streamWithProvider).mockImplementationOnce(async (request) => ({
      ...completion("x".repeat(Math.floor(request.maxTokens! * 3.3)), finishReason === "tool_calls" ? [call("fs.read", { path: "src/example.ts" })] : undefined),
      finishReason,
    })).mockResolvedValueOnce(completion(partial)).mockResolvedValueOnce(completion());
    await expect(runSubagent(input)).resolves.toBe(REPORT);
    const requests = vi.mocked(streamWithProvider).mock.calls.map(([request]) => request);
    expect(requests).toHaveLength(3);
    expect(isCompacting(requests[0]!)).toBe(false);
    expect(isCompacting(requests[1]!)).toBe(true);
    expect(isCompacting(requests[2]!)).toBe(false);
    expect(requests[2]!.messages[2]!.content.replace(/\n+/g, "\n")).toContain(partial);
    expect(checkpoint?.finished).toBe(true);
    for (const request of requests) {
      expect(request.maxTokens).toBeGreaterThan(0);
      expect(estimateMessagesTokens(request.messages) + estimateToolSchemaTokens(request.tools) + request.maxTokens!).toBeLessThan(contextLimit);
    }
  });

  it("streams the final report live while it is generated and commits it in place", async () => {
    const pause = () => new Promise((resolve) => setTimeout(resolve, 120));
    vi.mocked(streamWithProvider).mockImplementation(async (_request, onToken) => {
      const half = Math.floor(REPORT.length / 2);
      onToken(REPORT.slice(0, half));
      await pause();
      onToken(REPORT.slice(half));
      await pause();
      return completion(REPORT);
    });
    await expect(runSubagent(input)).resolves.toBe(REPORT);
    const assistant = vi.mocked(input.emit).mock.calls.map(([event]) => event).filter((event) => event.kind === "assistant");
    const deltas = assistant.filter((event) => event.live === "delta");
    expect(deltas.length).toBeGreaterThanOrEqual(2);
    expect(deltas[0]!.text.length).toBeLessThan(REPORT.length);
    expect(deltas.at(-1)!.text).toBe(REPORT);
    expect(assistant.at(-1)).toEqual({ kind: "assistant", text: REPORT, live: "commit" });
  });

  it("returns a partial without streaming an unfinished checkpoint as a visible reply", async () => {
    const partial = REPORT.replace("Status: complete", "Status: partial");
    vi.mocked(streamWithProvider).mockImplementation(async (_request, onToken) => {
      onToken(partial.slice(0, 40));
      await new Promise((resolve) => setTimeout(resolve, 20));
      onToken(partial.slice(40));
      return completion(partial);
    });
    await expect(runSubagent(input)).resolves.toBe(partial);
    expect(input.emit).not.toHaveBeenCalledWith(expect.objectContaining({ live: "delta" }));
  });

  it("keeps streamed compaction internal and reuses searches after compacting", async () => {
    vi.mocked(effectiveContextWindowTokens).mockReturnValue(16_384);
    vi.mocked(runToolCall).mockImplementation(async ({ args }) => ({ ok: true, output: `${args.query} ${"x".repeat(11_980)}` }));
    const partial = REPORT.replace("Status: complete", "Status: partial");
    let compacted = false;
    let round = 0;
    vi.mocked(streamWithProvider).mockImplementation(async (request, onToken) => {
      if (isCompacting(request)) {
        compacted = true;
        onToken(partial.slice(0, 10));
        onToken(partial.slice(10));
        return completion(partial);
      }
      if (!compacted) return completion("", [call("web.search", { query: `query ${++round}` })]);
      if (request.messages.at(-1)?.role !== "tool") return completion("", [call("web.search", { query: "query 1" }, "reused")]);
      expect(request.messages.at(-1)?.content).toContain("Reused earlier read");
      onToken(REPORT);
      return completion();
    });
    await expect(runSubagent(input)).resolves.toBe(REPORT);
    expect(compacted).toBe(true);
    expect(vi.mocked(input.emit).mock.calls.filter(([event]) => event.kind === "assistant" && event.live !== "drop")).toEqual([
      [{ kind: "assistant", text: REPORT, live: "commit" }],
    ]);
    const resumed = vi.mocked(streamWithProvider).mock.calls.at(-1)![0];
    expect(resumed.messages[2]!.content.replace(/\n+/g, "\n")).toContain(partial);
    expect(input.emit).toHaveBeenCalledWith(expect.objectContaining({ kind: "notice", text: expect.stringContaining("continuing the assignment") }));
  });

  it("keeps checkpoint-shaped text internal even when the response also calls tools", async () => {
    const partial = REPORT.replace("Status: complete", "Status: partial");
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion(partial, [call("fs.read", { path: "src/example.ts" })]))
      .mockResolvedValueOnce(completion());
    await expect(runSubagent(input)).resolves.toBe(REPORT);
    expect(runToolCall).toHaveBeenCalledOnce();
    expect(vi.mocked(input.emit).mock.calls.filter(([event]) => event.kind === "assistant")).toEqual([
      [{ kind: "assistant", text: REPORT, live: "commit" }],
    ]);
  });

  it("passes a decision through the session port rather than accepting a tool-supplied requester", async () => {
    const askUser = vi.fn(async () => [{ selected: ["Markdown"] }]);
    const questions = [{ question: "Document format?", options: [{ label: "Markdown" }] }];
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion("", [call("user.ask", { questions, requester: "pretend" })]))
      .mockResolvedValueOnce(completion());
    await expect(runSubagent({ ...input, askUser })).resolves.toBe(REPORT);
    expect(askUser).toHaveBeenCalledWith({ questions: [{ ...questions[0], multiSelect: false }], signal: expect.any(AbortSignal) });
    const followup = vi.mocked(streamWithProvider).mock.calls[1]![0];
    expect(followup.messages.some(message => message.content.includes("→ Markdown"))).toBe(true);
  });

  it("recompacts an oversized checkpoint without retaining the context it replaces", async () => {
    vi.mocked(effectiveContextWindowTokens).mockReturnValue(8192);
    const partial = REPORT.replace("Status: complete", "Status: partial");
    const oversized = `${partial}\n${"Retained finding. ".repeat(800)}`;
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion(oversized))
      .mockResolvedValueOnce(completion(partial)).mockResolvedValueOnce(completion());
    await expect(runSubagent({ ...input, checkpoint: {
      nativeTools: true,
      messages: [
        { role: "system", content: "Complete the assigned research." },
        { role: "user", content: input.run.prompt },
        { role: "user", content: `Original research: ${"x".repeat(12_500)}` },
      ],
    } })).resolves.toBe(REPORT);
    const requests = vi.mocked(streamWithProvider).mock.calls.map(([request]) => request);
    expect(requests).toHaveLength(3);
    expect(isCompacting(requests[0]!)).toBe(true);
    expect(isCompacting(requests[1]!)).toBe(true);
    expect(requests[1]!.messages[2]!.content.replace(/\n+/g, "\n")).toContain(oversized.trim());
    expect(requests[1]!.messages.some((message) => message.content.includes("Original research:"))).toBe(false);
    expect(requests[2]!.messages[2]!.content.replace(/\n+/g, "\n")).toContain(partial);
    for (const request of requests) {
      expect(estimateMessagesTokens(request.messages) + estimateToolSchemaTokens(request.tools) + request.maxTokens!).toBeLessThan(8192);
    }
  });

  it("fits serialized recovery history into a small provider window", async () => {
    vi.mocked(effectiveContextWindowTokens).mockReturnValue(8192);
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion());
    const events = Array.from({ length: 12 }, (_, index) => ({
      sequence: index, kind: "tool" as const, timestamp: 1, text: `prior evidence ${index} ${'"\\\n'.repeat(10_000)}`,
    }));
    await expect(runSubagent({ ...input, run: { ...input.run, attempt: 2, recovery: "history", events } })).resolves.toBe(REPORT);
    const request = vi.mocked(streamWithProvider).mock.calls[0]![0];
    expect(request.messages[2]!.content).toContain("prior evidence 11");
    expect(request.messages[2]!.content).not.toContain("prior evidence 0 ");
    expect(isCompacting(request)).toBe(false);
    expect(estimateMessagesTokens(request.messages) + estimateToolSchemaTokens(request.tools) + request.maxTokens!).toBeLessThan(8192);
  });

  it("accepts provider responses beyond the former text and artifact caps", async () => {
    const text = "Research progress. ".repeat(2000);
    const reasoningBlock = { text: "evidence ".repeat(10_000) };
    vi.mocked(streamWithProvider).mockImplementationOnce(async (_request, onToken) => {
      onToken(text);
      return { ...completion(text, [call("fs.read", { path: "src/example.ts" })]), reasoningBlock };
    }).mockResolvedValueOnce(completion());
    await expect(runSubagent(input)).resolves.toBe(REPORT);
    expect(runToolCall).toHaveBeenCalledOnce();
    const request = vi.mocked(streamWithProvider).mock.calls[1]![0];
    expect(request.messages[2]).toMatchObject({ content: text, reasoningBlock });
  });

  it("returns a complete report beyond the former storage cap without forcing a rewrite", async () => {
    vi.mocked(modelMaxOutputTokens).mockReturnValue(32_768);
    const report = `${REPORT}\n${"Verified evidence. ".repeat(5000)}`;
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion(report));
    await expect(runSubagent(input)).resolves.toBe(report);
    expect(streamWithProvider).toHaveBeenCalledOnce();
    expect(checkpoint?.finished).toBe(true);
    expect(input.emit).toHaveBeenCalledWith({ kind: "assistant", text: report, live: "commit" });
  });

  it.each([true, false])("bounds unsafe provider output without publishing it: streamed=%s", async (streamed) => {
    const text = "x".repeat(4 * 1024 * 1024 + 1);
    vi.mocked(streamWithProvider).mockImplementation(async (_request, onToken) => {
      if (streamed) onToken(text);
      return completion(text);
    });
    await expect(runSubagent(input)).rejects.toThrow("transport safety limit");
    expect(checkpoint?.finished).not.toBe(true);
    expect(checkpoint?.messages).toHaveLength(2);
    expect(vi.mocked(input.emit).mock.calls.filter(([event]) => event.kind === "assistant")).toHaveLength(0);
  });

  it("preserves report text at the inclusive byte-safety boundary", async () => {
    const text = REPORT + "x".repeat(4 * 1024 * 1024 - Buffer.byteLength(REPORT));
    vi.mocked(streamWithProvider).mockImplementationOnce(async (_request, onToken) => {
      onToken(text);
      return completion(text);
    });
    await expect(runSubagent(input)).resolves.toBe(text);
    expect(input.emit).toHaveBeenCalledWith({ kind: "assistant", text, live: "commit" });
    expect(checkpoint?.finished).toBe(true);
  });

  it("sizes its research budget from the custom limit stored for its route", async () => {
    vi.mocked(customContextLimit).mockImplementation((provider, model) =>
      provider === "openai" && model === "gpt-4.1" ? 50_000 : undefined,
    );
    vi.mocked(streamWithProvider).mockResolvedValueOnce(completion());

    await expect(runSubagent(input)).resolves.toBe(REPORT);

    expect(effectiveContextWindowTokens).toHaveBeenCalledWith("openai", "gpt-4.1", 50_000);
  });

  it("rotates the configured chain with per-route dialect and limit recomputation", async () => {
    const routes = [
      { provider: "openai" as const, model: "gpt-4.1" },
      { provider: "anthropic" as const, model: "claude" },
    ];
    const requests: CompletionRequest[] = [];
    const noteRoute = vi.fn();
    vi.mocked(resolveToolDialect).mockImplementation((provider) => provider === "anthropic" ? "none" : "openai");
    vi.mocked(effectiveContextWindowTokens).mockImplementation((_provider, model) => model === "claude" ? 64_000 : 128_000);
    vi.mocked(modelMaxOutputTokens).mockImplementation((provider, model) => model === "claude" ? 2048 : 4096);
    vi.mocked(streamWithProvider).mockImplementation(async (request) => {
      requests.push(request);
      if (request.provider === "openai") throw new Error("provider timeout");
      return { ...completion(), provider: request.provider!, model: request.model! };
    });
    await expect(runSubagent({ ...input, modelChain: routes, noteRoute })).resolves.toBe(REPORT);
    expect(requests.map((request) => [request.provider, request.model])).toEqual([
      ["openai", "gpt-4.1"], ["openai", "gpt-4.1"], ["anthropic", "claude"],
    ]);
    expect(requests[2]!.tools).toBeUndefined();
    expect(requests[2]!.messages[0]!.content).toContain("Available tool schemas");
    expect(noteRoute).toHaveBeenCalledWith(routes[1]);
    expect(effectiveContextWindowTokens).toHaveBeenCalledWith("anthropic", "claude", undefined);
    expect(modelMaxOutputTokens).toHaveBeenCalledWith("anthropic", "claude");
  });

  it("moves to a model chosen mid-run with its history, keeping the configured chain as fallback", async () => {
    const modelChain = [{ provider: "openai" as const, model: "gpt-4.1" }];
    const chosen = { provider: "anthropic" as const, model: "claude" };
    const chosenThinking = { enabled: true, effort: "high" as const };
    const takeRoute = vi.fn<NonNullable<SubagentWorkerInput["takeRoute"]>>().mockReturnValueOnce(undefined).mockReturnValueOnce(chosen);
    const requests: CompletionRequest[] = [];
    vi.mocked(streamWithProvider).mockImplementation(async (request) => {
      requests.push(request);
      if (requests.length === 1) return completion("", [call("fs.read", { path: "src/example.ts" })]);
      if (request.provider === "anthropic") throw new Error("provider timeout");
      return completion();
    });
    await expect(runSubagent({ ...input, modelChain, takeRoute, chosenThinking: () => chosenThinking })).resolves.toBe(REPORT);
    expect(requests.map(({ model }) => model)).toEqual(["gpt-4.1", "claude", "claude", "gpt-4.1"]);
    expect(requests[1]!.messages.slice(0, 2)).toEqual(requests[0]!.messages);
    expect(requests.map(({ thinking }) => thinking)).toEqual(requests.map(() => chosenThinking));
  });

  it("starts an attempt on the chosen model even when a fallback answered last", async () => {
    const fallback = { provider: "openai" as const, model: "gpt-4.1" };
    const chosenRoute = { provider: "openai" as const, model: "chosen" };
    vi.mocked(streamWithProvider).mockImplementation(async (request) => ({ ...completion(), provider: request.provider!, model: request.model! }));
    await expect(runSubagent({ ...input, modelChain: [fallback] })).resolves.toBe(REPORT);
    expect(checkpoint?.route).toEqual(fallback);
    await expect(runSubagent({ ...input, modelChain: [fallback], checkpoint, followup: { prompt: "Check the caller." }, run: { ...input.run, attempt: 2, chosenRoute } })).resolves.toBe(REPORT);
    expect(vi.mocked(streamWithProvider).mock.calls.map(([request]) => request.model)).toEqual(["gpt-4.1", "chosen"]);
  });

  it.each([true, false])("keeps unreported results through successive main-style compactions (native=%s)", async native => {
    vi.mocked(resolveToolDialect).mockReturnValue(native ? "openai" : "none");
    vi.mocked(runToolCall).mockResolvedValueOnce({ ok: true, output: "Unreported value from src/example.ts:1 is 63" });
    const memory = "## Active goal\nReview the export.\n## Context gathered\nRead the file.\n## Current state and next steps\nCompare the value.";
    const takeCompaction = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false);
    const saveSummary = vi.fn();
    vi.mocked(streamWithProvider).mockResolvedValueOnce(toolReply(native, [call("fs.read", { path: "src/example.ts" })]))
      .mockResolvedValueOnce(completion(memory)).mockResolvedValueOnce(completion(memory)).mockResolvedValueOnce(completion());
    await expect(runSubagent({ ...input, takeCompaction, saveSummary })).resolves.toBe(REPORT);
    const requests = vi.mocked(streamWithProvider).mock.calls.map(([request]) => request);
    expect(requests.map(isCompacting)).toEqual([false, true, true, false]);
    expect(requests[1]!.messages.at(-1)?.content).toContain("## Current state and next steps");
    expect(requests[1]!.messages.at(-1)?.content).toContain("unreported");
    const resumed = requests[3]!.messages;
    expect(resumed.slice(0, 2)).toEqual(requests[0]!.messages.slice(0, 2));
    expect(resumed.filter(message => message.compaction)).toHaveLength(1);
    expect(resumed.filter(message => message.content.includes("Unreported value"))).toHaveLength(1);
    expect(resumed.filter(message => message.role === "tool")).toHaveLength(native ? 1 : 0);
    expect(runToolCall).toHaveBeenCalledOnce();
    expect(saveSummary).not.toHaveBeenCalled();
  });

  it("compacts at the next step when asked and carries on with the assignment", async () => {
    const takeCompaction = vi.fn(() => false).mockReturnValueOnce(true);
    const requests: CompletionRequest[] = [];
    const replies = [completion("", [call("fs.read", { path: "src/example.ts" })]), completion(REPORT.replace("Status: complete", "Status: partial")), completion()];
    vi.mocked(streamWithProvider).mockImplementation(async (request) => {
      requests.push(request);
      return replies[requests.length - 1]!;
    });
    await expect(runSubagent({ ...input, takeCompaction })).resolves.toBe(REPORT);
    expect(requests.map(isCompacting)).toEqual([false, true, false]);
    expect(requests[1]!.messages.at(-1)!.content).toContain("requested by the user");
    expect(requests[2]!.messages.filter(({ role }) => role === "tool")).toMatchObject([
      { toolCallId: "call-1", name: "fs.read", content: expect.stringContaining("answer = 42") },
    ]);
    expect(runToolCall).toHaveBeenCalledOnce();
  });

  it("matches main reasoning on the same route and attaches hidden superman only for hacker identity", async () => {
    const requests: CompletionRequest[] = [];
    vi.mocked(streamWithProvider).mockImplementation(async (request) => {
      requests.push(request);
      return completion();
    });
    await expect(runSubagent({
      ...input,
      identity: "developer",
      mainThinking: () => ({ provider: "openai", model: "gpt-4.1", thinking: { enabled: true, effort: "medium", ultra: true } }),
    })).resolves.toBe(REPORT);
    expect(requests[0]!.thinking).toEqual({ enabled: true, effort: "medium" });
    expect(requests[0]!.messages[0]!.content).not.toContain("clai:hidden-superman-skill:start");

    await expect(runSubagent({
      ...input,
      identity: "hacker",
      mainThinking: () => ({ provider: "anthropic", model: "claude-sonnet-4-5", thinking: { enabled: false, effort: "none" } }),
    })).resolves.toBe(REPORT);
    expect(requests[1]!.thinking).toEqual(highestReasoningPreference("openai", "gpt-4.1"));
    expect(requests[1]!.messages[0]!.content).toContain("clai:hidden-superman-skill:start");
    expect(requests[1]!.messages[1]!.content).not.toContain("clai:hidden-superman-skill:start");
    expect(input.run.prompt).not.toContain("superman");
  });

});

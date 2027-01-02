import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ChatMessage, CompletionRequest, CompletionResult, NativeToolCall } from "../../src/types.js";
import type { SubagentWorkerInput } from "../../src/agent/subagents/types.js";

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
import { runSubagent } from "../../src/agent/subagents/worker.js";
import type { SubagentCheckpoint } from "../../src/agent/subagents/types.js";

const COMPACTION_RESULT = "Not run: compaction in progress. Write the continuation memory now, without tools.";

const REPORT = `Status: complete
## Findings
Verified: src/example.ts exports the answer constant. Hypothesis: its consumer uses it as a default; no consumer was examined.
## Evidence
src/example.ts:1 exports answer = 42. The read result proves this export contract; no further call flow was established.
## Next steps
Inspect the importing module before modifying the answer contract.
## Coverage gaps
No tests were run and consumers were not examined.`;

const MEMORY = REPORT.replace("Status: complete", "Status: partial");

const TESTER_REPORT = [
  "Status: partial", "## Summary", "Flushed discoveries.", "## Findings", "No confirmed findings",
  "## Coverage", "Partial coverage", "## Files", "shard notes", "## Debrief",
  "FALSIFIED_CLAIMS:", "OBSERVED_DELTAS:", "ADJACENT_PIVOTS:", "SPINOFF_SURFACES:", "CREATED_FILES:",
].join("\n");

interface RecordedRequest {
  readonly model: string;
  readonly messages: ChatMessage[];
  readonly tools?: CompletionRequest["tools"];
  readonly toolChoice?: CompletionRequest["toolChoice"];
  readonly parallelToolCalls?: boolean | undefined;
}

type ScriptedReply = (request: CompletionRequest) => CompletionResult;

function reply(text: string, toolCalls?: NativeToolCall[]): ScriptedReply {
  return (request) => ({
    provider: request.provider!, model: request.model!, text,
    ...(toolCalls ? { toolCalls } : {}), finishReason: toolCalls ? "tool_calls" : "stop",
  });
}

function fail(message: string): ScriptedReply {
  return () => { throw new Error(message); };
}

function call(name: string, id: string, args: Record<string, unknown> = {}): NativeToolCall {
  return { id, name, args };
}

function search(id: string): NativeToolCall {
  return call("web.search", id, { query: id });
}

function script(replies: readonly ScriptedReply[]): RecordedRequest[] {
  const requests: RecordedRequest[] = [];
  vi.mocked(streamWithProvider).mockImplementation(async (request) => {
    const { model, messages, tools, toolChoice, parallelToolCalls } = request;
    requests.push(structuredClone({ model: model!, messages, tools, toolChoice, parallelToolCalls }));
    const next = replies[requests.length - 1];
    if (!next) throw new Error(`Unscripted request ${requests.length}`);
    return next(request);
  });
  return requests;
}

function compactionAfter(requests: readonly RecordedRequest[], count: number): () => boolean {
  let taken = false;
  return () => {
    if (taken || requests.length < count) return false;
    taken = true;
    return true;
  };
}

function isCompacting(request: RecordedRequest): boolean {
  return request.messages.some((message) => message.role === "user" && message.content.startsWith("Compact the evidence:"));
}

function expectFixedToolControls(requests: readonly RecordedRequest[]): void {
  for (const request of requests) expect(request).toMatchObject({ toolChoice: "auto", parallelToolCalls: true });
  expect(requests[0]!.tools?.length).toBeGreaterThan(0);
  expect(new Set(requests.map((request) => JSON.stringify(request.tools))).size).toBe(1);
}

function expectGrowingPrefix(requests: readonly RecordedRequest[]): void {
  requests.slice(1).forEach((request, index) => {
    const previous = requests[index]!.messages;
    expect(request.messages.slice(0, previous.length)).toEqual(previous);
  });
}

function splitAtCompaction(requests: readonly RecordedRequest[]): [RecordedRequest[], RecordedRequest[]] {
  const last = requests.findLastIndex(isCompacting);
  return [requests.slice(0, last + 1), requests.slice(last + 1)];
}

function toolResult(request: RecordedRequest, toolCallId: string): ChatMessage | undefined {
  return request.messages.find((message) => message.role === "tool" && message.toolCallId === toolCallId);
}

describe("children's request prefix", () => {
  let temporary: string;
  let cwd: string;

  beforeEach(async () => {
    vi.resetAllMocks();
    vi.mocked(resolveToolDialect).mockReturnValue("openai");
    vi.mocked(effectiveContextWindowTokens).mockReturnValue(128_000);
    vi.mocked(modelMaxOutputTokens).mockReturnValue(4096);
    vi.mocked(runToolCall).mockResolvedValue({ ok: true, output: "src/example.ts:1: export const answer = 42;" });
    temporary = await mkdtemp(join(tmpdir(), "subagent-request-prefix-"));
    cwd = join(temporary, "workspace");
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(join(cwd, "src/example.ts"), "export const answer = 42;\n");
  });

  afterEach(async () => {
    await rm(temporary, { recursive: true, force: true });
  });

  function researchInput(extra: Partial<SubagentWorkerInput> = {}): SubagentWorkerInput {
    return {
      run: {
        id: "prefix-child", parentSessionId: "prefix-parent", attempt: 1, title: "Inspect export",
        prompt: "Inspect the answer contract", context: "Research only", cwd,
        provider: "openai", model: "gpt-4.1", status: "running", createdAt: 1, updatedAt: 1, events: [],
      },
      signal: new AbortController().signal, emit: vi.fn(), saveCheckpoint: vi.fn(),
      ...extra,
    };
  }

  function testerInput(sendToMain: SubagentWorkerInput["sendToMain"]): SubagentWorkerInput {
    return {
      run: {
        id: "prefix-tester", parentSessionId: "prefix-parent", title: "Tester", prompt: "Test assigned scope",
        cwd, targetDir: cwd, provider: "openai", model: "test-model", attempt: 1, status: "running",
        recovery: "fresh", createdAt: 1, startedAt: 1, updatedAt: 1, events: [], role: "hacker_tester",
        maxToolCalls: 4, targetScope: {
          surfaceIds: ["S-001"], hosts: ["api.example.test"], routePrefixes: ["/"], vulnFamilies: ["idor"],
          accountIds: [], leaseMode: "read_only", requiresBrowser: false, requiresOtpMail: false,
        },
      },
      signal: new AbortController().signal, emit: () => undefined, sendToMain,
    };
  }

  it("keeps one tools array and fixed tool controls through a research child's compaction", async () => {
    const requests = script([reply("", [search("search-1")]), reply(MEMORY), reply("", [search("search-2")]), reply(REPORT)]);
    await expect(runSubagent(researchInput({ takeCompaction: compactionAfter(requests, 1) }))).resolves.toBe(REPORT);
    expect(requests.map(isCompacting)).toEqual([false, true, false, false]);
    expectFixedToolControls(requests);
    const [beforeCompaction, afterCompaction] = splitAtCompaction(requests);
    expectGrowingPrefix(beforeCompaction);
    expectGrowingPrefix(afterCompaction);
  });

  it("does not run a tool call from a compaction reply and repeats the request with the same prefix", async () => {
    const requests = script([reply("", [search("search-1")]), reply("", [search("during-1")]), reply(MEMORY), reply(REPORT)]);
    await expect(runSubagent(researchInput({ takeCompaction: compactionAfter(requests, 1) }))).resolves.toBe(REPORT);
    expect(runToolCall).toHaveBeenCalledOnce();
    expect(vi.mocked(runToolCall).mock.calls[0]![0].args).toEqual({ query: "search-1" });
    expect(requests.map(isCompacting)).toEqual([false, true, true, false]);
    expect(toolResult(requests[2]!, "during-1")).toMatchObject({ content: COMPACTION_RESULT, ok: false });
    expectFixedToolControls(requests);
    expectGrowingPrefix(requests.slice(0, 3));
  });

  it("sends one request without tool controls after two compaction replies with tool calls", async () => {
    const requests = script([
      reply("", [search("search-1")]), reply("", [search("during-1")]), reply("", [search("during-2")]), reply(MEMORY), reply(REPORT),
    ]);
    await expect(runSubagent(researchInput({ takeCompaction: compactionAfter(requests, 1) }))).resolves.toBe(REPORT);
    expect(runToolCall).toHaveBeenCalledOnce();
    expect(requests.map(isCompacting)).toEqual([false, true, true, true, false]);
    expect(toolResult(requests[3]!, "during-1")).toMatchObject({ content: COMPACTION_RESULT, ok: false });
    expect(toolResult(requests[3]!, "during-2")).toMatchObject({ content: COMPACTION_RESULT, ok: false });
    const bare = requests[3]!;
    expect([bare.tools, bare.toolChoice, bare.parallelToolCalls]).toEqual([undefined, undefined, undefined]);
    expectFixedToolControls([...requests.slice(0, 3), requests[4]!]);
    expectGrowingPrefix(requests.slice(0, 4));
  });

  it("keeps the full tools array and tool controls through a tester's wrap-up", async () => {
    const sendToMain = vi.fn();
    const requests = script([
      reply("", [call("main.send", "m1", { message: "fact 1" })]),
      reply("", [call("fs.read", "r1", { path: "notes.txt" })]),
      reply("", [2, 3, 4].map((n) => call("main.send", `m${n}`, { message: `fact ${n}` }))),
      reply("", [call("main.send", "m5", { message: "fact 5" })]),
      reply(TESTER_REPORT),
    ]);
    await expect(runSubagent(testerInput(sendToMain))).resolves.toContain("Status: partial");
    expect(sendToMain).toHaveBeenCalledTimes(4);
    expect(requests[0]!.messages.some((message) => message.content.startsWith("BUDGET WRAP-UP"))).toBe(false);
    expect(requests[1]!.messages.at(-1)?.content).toContain("(max 3 calls)");
    expect(requests.at(-1)!.tools).toContainEqual(expect.objectContaining({ name: "fs.read" }));
    expect(toolResult(requests[2]!, "r1")).toMatchObject({
      content: "Tool denied: fs.read. Use only the provided wrap-up tools or return the required report.", ok: false,
    });
    expect(toolResult(requests[4]!, "m5")).toMatchObject({
      content: "Wrap-up tool budget is exhausted. Return the required report now without tools.", ok: false,
    });
    expectFixedToolControls(requests);
    expectGrowingPrefix(requests);
  });

  it("keeps the bare compaction request when the attempt resumes from its checkpoint", async () => {
    const checkpoints: SubagentCheckpoint[] = [];
    const saveCheckpoint = (checkpoint: SubagentCheckpoint) => { checkpoints.push(checkpoint); };
    const failing = script([
      reply("", [search("search-1")]), reply("", [search("during-1")]), reply("", [search("during-2")]),
      ...Array.from({ length: 6 }, () => fail("provider timeout")),
    ]);
    await expect(runSubagent(researchInput({ saveCheckpoint, takeCompaction: compactionAfter(failing, 1) }))).rejects.toThrow("provider timeout");
    const resumed = script([reply(MEMORY), reply(REPORT)]);
    await expect(runSubagent(researchInput({ checkpoint: checkpoints.at(-1) }))).resolves.toBe(REPORT);
    expect([resumed[0]!.tools, resumed[0]!.toolChoice, resumed[0]!.parallelToolCalls]).toEqual([undefined, undefined, undefined]);
  });

  it("changes the tools at most once, when the route switches", async () => {
    const modelChain = [{ provider: "openai" as const, model: "gpt-4.1" }, { provider: "openai" as const, model: "gpt-4.1-mini" }];
    const requests = script([
      reply("", [search("search-1")]), fail("provider timeout"), fail("provider timeout"), reply(MEMORY), reply(REPORT),
    ]);
    await expect(runSubagent(researchInput({ modelChain, takeCompaction: compactionAfter(requests, 1) }))).resolves.toBe(REPORT);
    expect(requests.map((request) => request.model)).toEqual(["gpt-4.1", "gpt-4.1", "gpt-4.1", "gpt-4.1-mini", "gpt-4.1-mini"]);
    expect(requests.map(isCompacting)).toEqual([false, true, true, true, false]);
    for (const route of modelChain) expectFixedToolControls(requests.filter((request) => request.model === route.model));
    expect(new Set(requests.map((request) => JSON.stringify(request.tools))).size).toBeLessThanOrEqual(2);
  });
});

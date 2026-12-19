import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompletionRequest, NativeToolCall, ToolCall } from "../../src/types.js";
import type { AgentEvent } from "../../src/agent/events.js";
import { runAgentTurn } from "../../src/agent/runner.js";
import { createSessionPolicy } from "../../src/agent/session-policy.js";

const stream = vi.hoisted(() => vi.fn());
vi.mock("../../src/llm/router.js", async (original) => ({
  ...await original<typeof import("../../src/llm/router.js")>(), streamWithProvider: stream,
}));
vi.mock("../../src/commands/providers.js", () => ({ ensureProviderConfigured: async () => undefined }));

const route = { provider: "openai", model: "gpt-test" } as const;
const read = (path: string, after?: number[]): ToolCall => ({
  name: "fs.read", args: { path, limit: 1, ...(after ? { after } : {}) },
});
const shell = (command: string, after?: number[]): ToolCall => ({
  name: "shell.exec", args: { command, ...(after ? { after } : {}) },
});
const finish: ToolCall = { name: "turn.end", args: { reason: "answered", answer: "Results reviewed." } };

function reply(calls: ToolCall[], native: boolean) {
  if (!native) return { ...route, text: calls.map(call => '```tool\n' + JSON.stringify(call) + '\n```').join('\n'), finishReason: "stop" };
  const toolCalls: NativeToolCall[] = calls.map((call, i) => ({ id: `${call.name}-${i}`, ...call }));
  return { ...route, text: "", toolCalls, finishReason: "tool_calls" };
}

async function runBatch(calls: ToolCall[], toolCalling: "native" | "text" = "native") {
  const requests: CompletionRequest[] = [];
  const events: AgentEvent[] = [];
  const started: ToolCall[] = [];
  stream.mockImplementation(async (request: CompletionRequest) => {
    if (requests.length > 1) throw new Error("Unexpected follow-up request");
    requests.push({ ...request, messages: structuredClone(request.messages) });
    return reply(requests.length === 1 ? calls : [finish], toolCalling === "native");
  });
  await runAgentTurn("Check the project metadata.", {
    ...route, toolCalling, session: createSessionPolicy(crypto.randomUUID()),
    onEvent: event => events.push(event), onToolStart: call => { started.push(call); },
  });
  expect(requests).toHaveLength(2);
  const receipts = requests[1]!.messages.filter(message => message.role === "tool");
  const timeline = events.flatMap(event => event.type === "tool-start" || event.type === "tool-result" ? [event.type] : []);
  return { requests, started, receipts, timeline, events };
}

beforeEach(() => { stream.mockReset(); });
afterEach(() => { vi.restoreAllMocks(); });

describe("scheduling calls in one model response", () => {
  it("runs independent commands serially under pressure without changing receipts or raising errors", async () => {
    vi.spyOn(process, "availableMemory").mockReturnValue(64 * 1024 ** 2);
    const { timeline, receipts, started } = await runBatch([
      shell("node --version", []), shell("node -p 123", []), read("package.json", [1, 2]),
    ]);
    expect(started).toHaveLength(3);
    expect(timeline.slice(0, 6)).toEqual(started.flatMap(() => ["tool-start", "tool-result"]));
    expect(receipts.map(message => message.toolCallId)).toEqual(["shell.exec-0", "shell.exec-1", "fs.read-2"]);
    expect(receipts.map(message => message.ok)).toEqual([true, true, true]);
  });

  it("overlaps explicitly independent foreground commands and releases just the ready dependent", async () => {
    vi.spyOn(os, "availableParallelism").mockReturnValue(2);
    vi.spyOn(process, "availableMemory").mockReturnValue(1024 ** 3);
    const calls = [shell('node -e "setTimeout(() => console.log(1), 450)"', []), shell("node --version", []), read("package.json", [2])];
    const { started, timeline, receipts, requests } = await runBatch(calls);
    expect(timeline.slice(0, 4)).toEqual(["tool-start", "tool-start", "tool-result", "tool-start"]);
    expect(receipts.map(message => message.toolCallId)).toEqual(["shell.exec-0", "shell.exec-1", "fs.read-2"]);
    expect(receipts.map(message => message.ok)).toEqual([true, true, true]);
    expect(started).toHaveLength(3);
    expect(started.every(call => !("after" in call.args))).toBe(true);
    const submitted = requests[1]!.messages.find(message => message.toolCalls)?.toolCalls;
    expect(submitted?.map(call => call.args.after)).toEqual([[], [], [2]]);
  });

  it.each(["native", "text"] as const)("skips failed descendants, not independent calls, on %s", async protocol => {
    const { started, receipts, events } = await runBatch([
      read("missing-parallel-fixture"), shell("node --version", [1]), read("package.json"), read("tsconfig.json", [2, 3]),
    ], protocol);
    expect(started.map(call => call.args.path).sort()).toEqual(["missing-parallel-fixture", "package.json"]);
    expect(receipts.map(message => message.ok)).toEqual([false, false, true, false]);
    expect(receipts[1]!.content).toMatch(/skipped.*1/i);
    expect(receipts[3]!.content).toMatch(/skipped.*2/i);
    expect(events.filter(event => event.type === "tool-result" && !event.ok)).toHaveLength(3);
  });

  it("keeps a command without scheduling metadata as an ordering barrier", async () => {
    const { timeline } = await runBatch([shell('node -p "1"'), read("package.json")]);
    expect(timeline.slice(0, 4)).toEqual(["tool-start", "tool-result", "tool-start", "tool-result"]);
  });
});

describe("call scheduling validation", () => {
  it.each(["native", "text"] as const)("joins two successful calls in one %s request and waits for both", async protocol => {
    const { events, started, receipts } = await runBatch([
      read("package.json"), read("tsconfig.json"), shell("node --version", [1, 2, 1]),
    ], protocol);
    const starts = events.filter(event => event.type === "tool-start");
    expect(starts).toHaveLength(3);
    const beforeJoin = events.slice(0, events.indexOf(starts[2]!));
    const completed = beforeJoin.flatMap(event => event.type === "tool-result" ? [event.id] : []);
    expect(completed.sort()).toEqual(starts.slice(0, 2).map(event => event.id).sort());
    expect(started.at(-1)?.args.command).toBe("node --version");
    expect(receipts.map(message => message.ok)).toEqual([true, true, true]);
  });

  it("rejects invalid, self, and forward references without running the affected calls", async () => {
    const malformed: unknown[] = [[1], [3], [0], [-1], [1.1], ["1"], null, 1, {}];
    const calls = malformed.map((after, i) => ({ name: "fs.read", args: { path: String(i), after } }));
    const { started, receipts } = await runBatch([...calls, read("package.json", [])]);
    expect(started).toEqual([read("package.json")]);
    expect(receipts).toHaveLength(calls.length + 1);
    for (const result of receipts.slice(0, -1)) expect(result.content).toMatch(/skipped.*after.*1-based/i);
    expect(receipts.at(-1)?.ok).toBe(true);
  });

  it("does not attempt a dependent write or request its approval after a failed read", async () => {
    const write = { name: "fs.edit", args: { path: "missing-schedule-fixture", oldText: "a", newText: "b", after: [1] } };
    const { receipts, started } = await runBatch([read("missing-schedule-fixture"), write, read("package.json")]);
    expect(started.map(call => call.name)).toEqual(["fs.read", "fs.read"]);
    expect(receipts[1]?.content).toMatch(/skipped fs.edit.*1/i);
    expect(receipts[2]?.ok).toBe(true);
  });
});

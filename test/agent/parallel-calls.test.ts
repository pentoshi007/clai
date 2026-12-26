import os from "node:os";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AgentEventAdapter } from "../../src/app/adapters/agent-event-adapter.js";
import { asSessionId, asTurnId } from "../../src/app/events/app-event.js";
import { OutputSpool } from "../../src/app/events/event-buffer.js";
import { EventSequencer, createCountingIdFactory } from "../../src/app/events/sequencer.js";
import { applyAppEvent } from "../../src/ui-core/state/transcript/apply-app-event.js";
import { EMPTY_TRANSCRIPT_STATE, transcriptItems } from "../../src/ui-core/state/transcript-types.js";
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

function reply(calls: ToolCall[], native: boolean) {
  if (!calls.length) return { ...route, text: "Results reviewed.", finishReason: "stop" };
  if (!native) return { ...route, text: calls.map(call => '```tool\n' + JSON.stringify(call) + '\n```').join('\n'), finishReason: "stop" };
  const toolCalls: NativeToolCall[] = calls.map((call, i) => ({ id: `${call.name}-${i}`, ...call }));
  return { ...route, text: "", toolCalls, finishReason: "tool_calls" };
}

async function runBatch(calls: ToolCall[], toolCalling: "native" | "text" = "native") {
  const requests: CompletionRequest[] = [];
  const events: AgentEvent[] = [];
  const started: ToolCall[] = [];
  let settledAtFollowUp = 0;
  stream.mockImplementation(async (request: CompletionRequest) => {
    if (requests.length > 1) throw new Error("Unexpected follow-up request");
    if (requests.length === 1) settledAtFollowUp = events.filter(event => event.type === "tool-result").length;
    requests.push({ ...request, messages: structuredClone(request.messages) });
    return reply(requests.length === 1 ? calls : [], toolCalling === "native");
  });
  await runAgentTurn("Check the project metadata.", {
    ...route, toolCalling, session: createSessionPolicy(crypto.randomUUID()),
    onEvent: event => events.push(event), onToolStart: call => { started.push(call); },
  });
  expect(requests).toHaveLength(2);
  const receipts = requests[1]!.messages.filter(message => message.role === "tool");
  const timeline = events.flatMap(event => event.type === "tool-start" || event.type === "tool-result" ? [event.type] : []);
  return { requests, started, receipts, timeline, events, settledAtFollowUp };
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

async function verificationFixture() {
  const cwd = await mkdtemp(join(os.tmpdir(), "clai parallel checks "));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const file = (name: string, text: string) => writeFile(join(cwd, name), text);
  const waitFor = (marker: string, signal: string, result: string) => `
    const fs = require('node:fs');
    fs.writeFileSync('${signal}', 'ready');
    const tick = setInterval(() => {
      if (!fs.existsSync('${marker}')) return;
      clearInterval(tick);
      console.log('${result}');
    }, 10);
    setTimeout(() => process.exit(10), 8000).unref();
  `;
  await Promise.all([
    file("package.json", JSON.stringify({ name: "parallel-fixture", scripts: { build: "node build.cjs" } })),
    file("build.cjs", waitFor("joined", "building", "BUILD_FINISHED")),
    file("fast.test.cjs", waitFor("building", "testing", "FAST_FINISHED")),
    file("join.test.cjs", "require('node:fs').writeFileSync('joined', 'ok'); console.log('JOIN_FINISHED');"),
    file("failed.test.cjs", "console.log('EXPECTED_FAILURE'); process.exitCode = 7;"),
  ]);
  const check = (command: string, after?: number[]): ToolCall => ({
    name: "shell.exec", args: { command, cwd, timeoutMs: 12000, ...(after ? { after } : {}) },
  });
  return [
    check("npm run --silent build"), check("node fast.test.cjs"), check("node join.test.cjs", [2]),
    check("node failed.test.cjs"), check("node skipped.test.cjs", [4]),
  ];
}

function replayCards(events: AgentEvent[]) {
  const seq = new EventSequencer(asSessionId("parallel"), createCountingIdFactory(), { now: Date.now });
  const spool = new OutputSpool();
  const turn = asTurnId("verification");
  let state = applyAppEvent(EMPTY_TRANSCRIPT_STATE, seq.build("turn-started", { prompt: "Check" }, turn));
  const cards = () => transcriptItems(state).filter(item => item.kind === "tool");
  const frames: string[][] = [];
  const adapter = new AgentEventAdapter(seq, spool, event => {
    state = applyAppEvent(state, event);
    if (event.type === "tool-started") frames.push(cards().map(item => item.status));
  });
  adapter.setTurn(turn);
  for (const event of events) adapter.ingest(event);
  return { frames, outputs: cards().map(item => spool.tail(item.toolCallId)), cards: cards() };
}

it.each(["native", "text"] as const)("runs real overlapping checks, streams separate UI cards and sends one ordered %s batch", async protocol => {
  vi.spyOn(os, "availableParallelism").mockReturnValue(2);
  vi.spyOn(process, "availableMemory").mockReturnValue(2 * 1024 ** 3);
  const calls = await verificationFixture();
  const { receipts, timeline, started, events, settledAtFollowUp } = await runBatch(calls, protocol);
  expect(started).toHaveLength(4);
  expect(timeline.slice(0, 3)).toEqual(["tool-start", "tool-start", "tool-result"]);
  expect(settledAtFollowUp).toBe(5);
  expect(receipts.map(item => item.ok)).toEqual([true, true, true, false, false]);
  expect(receipts[4]?.content).toMatch(/skipped.*4/i);
  const { frames, cards, outputs } = replayCards(events);
  expect(cards.map(item => item.argsDisplay), JSON.stringify(frames)).toHaveLength(5);
  expect(frames.map(frame => frame.slice(0, 2))).toContainEqual(["running", "running"]);
  expect(cards[3]?.exitCode).toBe(7);
  const markers = ["BUILD_FINISHED", "FAST_FINISHED", "JOIN_FINISHED", "EXPECTED_FAILURE"];
  for (const [index, marker] of markers.entries()) {
    expect(receipts[index]?.content).toContain(marker);
    expect(outputs[index]).toContain(marker);
    expect(outputs.filter(text => text.includes(marker))).toHaveLength(1);
  }
}, 30000);

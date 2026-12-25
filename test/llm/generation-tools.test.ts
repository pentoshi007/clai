import { countTokens } from "gpt-tokenizer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAnthropicToolStreamState, handleAnthropicStreamEvent } from "../../src/llm/adapters/anthropic-tools.js";
import { GenerationProgressTracker } from "../../src/llm/generation-progress.js";
import { runGenerationAttempt, withUnrecordedTransport } from "../../src/llm/operation-usage.js";
import { accumulateOpenAiToolCallDelta, type OpenAiToolCallAccumulator } from "../../src/llm/tool-protocol.js";

const first = '{"path":"file.ts","oldText":"original",';
const second = '"newText":"你好 👋"}';
const usage = { exact: true, completionTokens: 80, reasoningTokens: 30, promptTokens: 3000, totalTokens: 3080 };
let now = 0;

beforeEach(() => {
  now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each(["openai", "anthropic"] as const)("measures %s fs.edit before a 4 KiB tool notification or assistant text", async provider => {
  const publish = vi.fn();
  const state = createAnthropicToolStreamState();
  const calls = new Map<number, OpenAiToolCallAccumulator>();
  const push = (text: string) => {
    if (provider === "openai") {
      accumulateOpenAiToolCallDelta(calls, { index: 0, function: { name: "fs_edit", arguments: text } });
    } else {
      handleAnthropicStreamEvent(state, { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: text } });
    }
  };
  const result = await runGenerationAttempt({ messages: [], onGenerationProgress: publish }, {
    provider, mode: "stream", model: "fixture", reason: "initial",
  }, async () => {
    handleAnthropicStreamEvent(state, { type: "content_block_start", content_block: { type: "tool_use", name: "fs_edit" } });
    now = 1_000;
    push(first);
    expect(publish).toHaveBeenLastCalledWith({ phase: "tool", outputTokens: countTokens(first), durationMs: now, estimated: true });
    now = 2_000;
    push(second);
    expect(publish).toHaveBeenLastCalledWith({ phase: "tool", outputTokens: countTokens(first + second), durationMs: now, estimated: true });
    now = 3_000;
    withUnrecordedTransport(() => push("probe"));
    expect(publish).toHaveBeenCalledTimes(2);
    return { provider, text: "", model: "fixture", toolCalls: [{ id: "1", name: "fs.edit", args: {} }], usage };
  });
  expect(result.generationProgress).toEqual({ phase: "tool", durationMs: 3_000, outputTokens: 80 });
});

it("counts parallel snapshots once, times pauses, reconciles usage and resets on retry", () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const publish = vi.fn();
  const tracker = new GenerationProgressTracker(publish, 0);
  now = 500;
  tracker.observe({ type: "reasoning_delta", text: " think" });
  now = 1_000;
  tracker.observeToolArguments(0, first);
  tracker.observeToolArguments(0, first);
  tracker.observeToolArguments(1, "{}" );
  now = 2_000;
  tracker.observeToolArguments(0, first + second);
  const outputTokens = countTokens(first + second) + countTokens("{}") + 1;
  expect(publish).toHaveBeenLastCalledWith({ phase: "tool", outputTokens, durationMs: now, estimated: true });
  now = 3_000;
  vi.advanceTimersByTime(250);
  expect(publish).toHaveBeenLastCalledWith({ phase: "tool", outputTokens, durationMs: now, estimated: true });
  tracker.observeUsage(usage);
  expect(publish).toHaveBeenLastCalledWith({ phase: "tool", outputTokens: 80, durationMs: now });
  tracker.reset(now);
  now += 1_000;
  tracker.observeToolArguments(0, "{}");
  expect(tracker.finish(1_000)).toEqual({ phase: "tool", outputTokens: countTokens("{}"), durationMs: 1_000, estimated: true });
  expect(vi.getTimerCount()).toBe(0);
});

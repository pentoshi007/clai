import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { countTokens } from "gpt-tokenizer";
import { generationTokensPerSecond, type GenerationProgress } from "../../src/llm/generation-metrics.js";
import { GenerationProgressTracker } from "../../src/llm/generation-progress.js";
import { parseGeminiUsage, parseOpenAiUsage } from "../../src/llm/token-usage.js";

let now = 0;
let progress: GenerationProgressTracker;
let latest: GenerationProgress | undefined;
beforeEach(() => {
  now = 0;
  latest = undefined;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  progress = new GenerationProgressTracker((value) => { latest = value; }, 0);
});
afterEach(() => { progress.close(); vi.restoreAllMocks(); });

const usage = (total: number, reasoning?: number) => parseOpenAiUsage({
  prompt_tokens: 100_000, prompt_tokens_details: { cached_tokens: 99_999 },
  completion_tokens: total, completion_tokens_details: { reasoning_tokens: reasoning },
});

describe("reasoning and response throughput", () => {
  it.each([
    ["OpenAI", usage(1_050, 1_000)],
    ["Gemini", parseGeminiUsage({ candidatesTokenCount: 50, thoughtsTokenCount: 1_000 })],
  ] as const)("keeps %s phase counters and elapsed times separate", (_, final) => {
    now = 4_000;
    progress.observe({ type: "reasoning_delta", text: " think".repeat(900) });
    progress.observeUsage(usage(1_000, 1_000));
    expect(latest).toMatchObject({ phase: "reasoning", outputTokens: 1_000, durationMs: 4_000 });
    expect(generationTokensPerSecond(latest)).toBe(250);
    now = 5_000;
    progress.observe({ type: "answer_delta", text: " answer".repeat(45) });
    expect(generationTokensPerSecond(latest)).toBe(45);
    progress.observeUsage(final);
    expect(generationTokensPerSecond(latest)).toBe(50);
    expect(latest?.estimated).toBeUndefined();
    expect(progress.finish(now, final)).toEqual(latest);
  });

  it("does not convert a deferred private note or reasoning summary into answer tokens or a new clock", () => {
    now = 5_000;
    progress.observe({ type: "answer_delta", text: " answer".repeat(50) });
    for (const deferred of [{ kind: "private", tokens: 1_000 }, { kind: "summary" }] as const) {
      progress.observe({ type: "reasoning_delta", text: "note".repeat(600), deferred });
    }
    const final = progress.finish(now, usage(1_050, 1_000));
    expect(generationTokensPerSecond(final)).toBe(10);
    expect(final?.phase).not.toBe("reasoning");
    expect(final?.estimated).toBeUndefined();
  });

  it("tokenizes the joined stream instead of extrapolating from UTF-16 length, bytes, or chunks", () => {
    const text = " answer".repeat(50) + " 你好 ⚡️ abcdefghijklmnopqrstuvwxyz";
    for (const part of text.split("")) {
      now += 10;
      progress.observe({ type: "answer_delta", text: part });
    }
    expect(progress.finish(now)).toMatchObject({ estimated: true, outputTokens: countTokens(text), durationMs: now });
  });

  it("keeps the visible estimate if tools or unsplit reasoning make a provider total ambiguous", () => {
    now = 1_000;
    progress.observe({ type: "reasoning_delta", text: " think".repeat(400) });
    now = 3_000;
    progress.observe({ type: "answer_delta", text: " answer".repeat(10) });
    progress.observeUsage(usage(410));
    expect(latest).toMatchObject({ outputTokens: 10, durationMs: 2_000, estimated: true });
    progress.observe({ type: "tool_arguments_delta", index: 0, argumentsBytes: 1_000_000 });
    expect(progress.finish(now, usage(40_410, 400))).toMatchObject({ outputTokens: 10, durationMs: 2_000, estimated: true });
  });

});

describe("stream boundaries and buffered answers", () => {
  it.each([true, false])("counts a turn.end answer once (streamed=%s) without counting the tool envelope", (streamed) => {
    now = 2_000;
    progress.observe({ type: "reasoning_delta", text: " think".repeat(50) });
    now = 3_000;
    const answer = " answer".repeat(20);
    if (streamed) progress.observe({ type: "answer_delta", text: answer });
    const call = { id: "end", name: "turn.end", args: { reason: "answered", answer } };
    expect(progress.finish(now, usage(100, 50), [call])).toEqual({
      phase: "response", estimated: true, outputTokens: 20, durationMs: 1_000,
    });
  });

  it("does not substitute provider totals for tool-only or unmeasurably short streams", () => {
    now = 4_000;
    progress.observe({ type: "tool_arguments_delta", index: 0, argumentsBytes: 100_000 });
    expect(progress.finish(now, usage(20_000))).toBeUndefined();
    const burst = new GenerationProgressTracker(() => {}, now);
    expect(burst.finish(0.01, usage(400))).toBeUndefined();
  });

  it("does not extrapolate a sub-millisecond answer burst after buffered reasoning", () => {
    now = 4_999.99;
    progress.observe({ type: "reasoning_delta", text: " think".repeat(400) });
    now = 5_000;
    progress.observe({ type: "answer_delta", text: " answer".repeat(50) });
    expect(generationTokensPerSecond(progress.finish(now, usage(450, 400)))).toBe(10);
  });

  it("does not accelerate when a buffered response pauses or gets its final counter", () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      now = 4_999.99;
      progress.observe({ type: "reasoning_delta", text: " think".repeat(400) });
      now = 5_000;
      progress.observe({ type: "answer_delta", text: " answer".repeat(50) });
      expect(generationTokensPerSecond(latest)).toBe(10);
      now = 5_250;
      vi.advanceTimersByTime(250);
      expect(generationTokensPerSecond(latest)).toBeCloseTo(50 / 5.25);
      expect(generationTokensPerSecond(progress.finish(now, usage(450, 400)))).toBeCloseTo(50 / 5.25);
    } finally {
      vi.useRealTimers();
    }
  });

  it("recognizes inline thinking even when the tags are split across frames", () => {
    now = 500;
    progress.observe({ type: "answer_delta", text: "<thi" });
    now = 1_000;
    progress.observe({ type: "answer_delta", text: `nk>${" reason".repeat(50)}</think>` });
    expect(latest).toMatchObject({ phase: "reasoning", outputTokens: 50 });
    now = 3_000;
    progress.observe({ type: "answer_delta", text: " answer".repeat(20) });
    expect(progress.finish(now, usage(70))).toMatchObject({ outputTokens: 20, estimated: true, durationMs: 2_000 });
  });
});

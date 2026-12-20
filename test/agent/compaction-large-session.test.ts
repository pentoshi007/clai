import { beforeEach, expect, it, vi } from "vitest";
import type { ChatMessage, CompletionRequest, CompletionResult, SuccessfulRequestSnapshot } from "../../src/types.js";
import { buildDirectCompactionPrompt, COMPACTION_INPUT_SAFETY_TOKENS, COMPACTION_MAX_COMPLETION_TOKENS } from "../../src/agent/compaction-summary.js";
import { accountAssembledRequest } from "../../src/agent/request-accounting.js";
import { createCompactionSummarizer } from "../../src/agent/turn/compaction-summarizer.js";
import { selectCompactionReplaySnapshot } from "../../src/agent/turn/compaction-replay-selection.js";
import { summarizeForSessionCompact } from "../../src/app/controllers/session-compact-helper.js";
import { withSessionAffinity } from "../../src/llm/session-affinity.js";
import { rememberObservedOutputCap } from "../../src/llm/model-limit-store.js";
import { markStreamEmittedBytes } from "../../src/llm/stream-progress.js";
import { wirePrefix } from "./wire-prefix.js";

const { dispatch } = vi.hoisted(() => ({ dispatch: vi.fn<(request: CompletionRequest) => Promise<CompletionResult>>() }));
vi.mock("../../src/llm/router.js", () => ({ completeWithProvider: dispatch, streamWithProvider: dispatch }));

const route = { provider: "openai", model: "large-session-fixture" } as const;
const memory = "## Current state and next steps\n- Verify the remaining changes.";

function snapshot(tokens: number): SuccessfulRequestSnapshot {
  return {
    ...route,
    messages: [
      { role: "system", content: "Stable agent rules" },
      { role: "user", content: "Review the changes." },
      { role: "assistant", content: "x".repeat(Math.floor(tokens * 3.3)) },
      { role: "user", content: "Check the latest results." },
    ],
    tools: [{ name: "fs.read", wireName: "fs_read", description: "Read files", parameters: { type: "object", properties: {} } }],
    toolChoice: "auto",
    parallelToolCalls: true,
    thinking: { enabled: true, effort: "medium" },
  };
}

function requestSize(request: CompletionRequest): number {
  return accountAssembledRequest({ ...request, ...route, reasoning: request.thinking, stream: true }).accounting.requestTokens;
}

beforeEach(() => {
  dispatch.mockReset().mockResolvedValue({ ...route, text: memory, finishReason: "stop" });
});

it.each(["manual", "automatic"])("finishes a dense 800k-token %s compaction in one cache-aligned request", async mode => {
  const prior = snapshot(800_000);
  const history: ChatMessage[] = [...prior.messages, { role: "assistant", content: "Test results received." }];
  const contextLimitTokens = 1_000_000;
  const baseRequest = selectCompactionReplaySnapshot({ ...route, snapshot: prior, history, contextLimitTokens, durableEnvelope: undefined });
  expect(baseRequest).toBe(prior);
  const prompt = buildDirectCompactionPrompt({ messages: history });
  const full = `## Work done\n${"Verified result. ".repeat(4000).trimEnd()}\n${memory}`;
  dispatch.mockImplementation(async request => {
    const fits = (request.maxTokens ?? 0) >= 32_768;
    return { ...route, text: fits ? full : "## Work done\nPartial", finishReason: fits ? "stop" : "length" };
  });
  const automatic = createCompactionSummarizer({
    ...route, history, state: { replaySnapshot: baseRequest }, currentContextLimitTokens: () => contextLimitTokens,
    toolsForSourceMessages: () => undefined, writeDelta: () => undefined,
  });
  await withSessionAffinity("large-session", async () => {
    const summary = mode === "manual"
      ? await summarizeForSessionCompact(prompt, { ...route, baseRequest, history, contextLimitTokens })
      : await automatic(prompt, { phase: "single", sourceMessages: history });
    expect(summary === full).toBe(true);
    expect(dispatch).toHaveBeenCalledTimes(1);
    const sent = dispatch.mock.calls[0]![0];
    expect(sent.maxTokens).toBe(65_536 + 8_192);
    expect(sent.maxTokens! + requestSize(sent) + COMPACTION_INPUT_SAFETY_TOKENS).toBeLessThanOrEqual(contextLimitTokens);
    expect(sent.messages.slice(-2)).toEqual([history.at(-1), { role: "user", content: prompt }]);
    expect(sent.messages).toHaveLength(history.length + 1);
    const normal = wirePrefix({ ...prior, messages: [...prior.messages], tools: prior.tools?.slice() }, "chat");
    const compact = wirePrefix(sent, "chat");
    expect(compact.header).toBe(normal.header);
    expect(compact.timeline.slice(0, normal.timeline.length)).toEqual(normal.timeline);
  });
});

it("does not reserve a large allowance just because the window is large", async () => {
  const baseRequest = snapshot(100);
  await summarizeForSessionCompact("Summarize", { ...route, baseRequest, contextLimitTokens: 1_000_000 });
  expect(dispatch.mock.calls[0]![0].maxTokens).toBe(COMPACTION_MAX_COMPLETION_TOKENS + 8_192);
});

it("uses only spare space for growth rather than displacing the cached history", async () => {
  const prior = snapshot(400_000);
  const history = [...prior.messages];
  const prompt = buildDirectCompactionPrompt({ messages: history });
  const input = requestSize({ ...prior, tools: prior.tools?.slice(), messages: [...history, { role: "user", content: prompt }] });
  const contextLimitTokens = input + COMPACTION_INPUT_SAFETY_TOKENS + 22_000;
  const baseRequest = selectCompactionReplaySnapshot({ ...route, snapshot: prior, history, contextLimitTokens, durableEnvelope: undefined });
  expect(baseRequest).toBe(prior);
  await summarizeForSessionCompact(prompt, { ...route, baseRequest, history, contextLimitTokens });
  expect(dispatch).toHaveBeenCalledTimes(1);
  const sent = dispatch.mock.calls[0]![0];
  expect(sent.maxTokens).toBe(22_000);
  expect(sent.messages.slice(0, -1)).toEqual(history);
});

it.each([8_192, 32_768])("plans and sends the same replay under a %i-token provider cap", async cap => {
  const model = `capped-${cap}`;
  rememberObservedOutputCap(route.provider, model, cap);
  const prior = { ...snapshot(480_000), model };
  const history = [...prior.messages];
  const prompt = buildDirectCompactionPrompt({ messages: history });
  const contextLimitTokens = 480_000 + cap + COMPACTION_INPUT_SAFETY_TOKENS + 4_000;
  const baseRequest = selectCompactionReplaySnapshot({ ...route, model, snapshot: prior, history, contextLimitTokens, durableEnvelope: undefined });
  expect(baseRequest).toBe(prior);
  await summarizeForSessionCompact(prompt, { ...route, model, baseRequest, history, contextLimitTokens });
  expect(dispatch.mock.calls[0]![0].maxTokens).toBe(cap);
});

it("scales the allowance without reasoning and stops as soon as a short summary is complete", async () => {
  const prior = snapshot(360_000);
  const sourceMessages = prior.messages;
  const text = await summarizeForSessionCompact("Summarize", { ...route, sourceMessages, contextLimitTokens: 1_000_000 });
  expect(text).toBe(memory);
  expect(dispatch).toHaveBeenCalledTimes(1);
  const sent = dispatch.mock.calls[0]![0];
  expect(sent.maxTokens).toBe(Math.ceil(requestSize(sent) / 12));
});

it("accounts for a larger measured input before growing the summary", async () => {
  const baseRequest = snapshot(400_000);
  await summarizeForSessionCompact("Summarize", {
    ...route, baseRequest, contextLimitTokens: 500_000, measureRequestTokens: () => 470_000,
  });
  expect(dispatch.mock.calls[0]![0].maxTokens).toBe(30_000 - COMPACTION_INPUT_SAFETY_TOKENS);
});

it("does not accept a partial memory when a provider still stops at its hard cap", async () => {
  const baseRequest = snapshot(400_000);
  dispatch.mockResolvedValue({ ...route, text: memory.repeat(25), finishReason: "length" });
  await expect(summarizeForSessionCompact("Summarize", { ...route, baseRequest, contextLimitTokens: 1_000_000 }))
    .rejects.toThrow(/summary output limit.*original context retained/);
  expect(dispatch).toHaveBeenCalledTimes(1);
});

function rejectedBudget() {
  return Object.assign(new Error("max_tokens must be less than or equal to 32768"), { status: 400 });
}

it("learns a previously unknown output limit without changing the prefix or repeating the rejection", async () => {
  const baseRequest = { ...snapshot(420_000), model: "new-provider-limit" };
  const opts = { ...route, model: baseRequest.model, baseRequest, contextLimitTokens: 1_000_000 };
  dispatch.mockRejectedValueOnce(rejectedBudget());
  expect(await summarizeForSessionCompact("Summarize", opts)).toBe(memory);
  expect(dispatch).toHaveBeenCalledTimes(2);
  const first = dispatch.mock.calls[0]![0];
  expect(first.maxTokens).toBeGreaterThan(32_768);
  expect(dispatch.mock.calls[1]![0]).toEqual({ ...first, maxTokens: 32_768 });
  await summarizeForSessionCompact("Summarize", opts);
  expect(dispatch).toHaveBeenCalledTimes(3);
  expect(dispatch.mock.calls[2]![0].maxTokens).toBe(32_768);
});

it("does not replay a partially emitted stream on a budget error", async () => {
  const baseRequest = snapshot(420_000);
  const failure = markStreamEmittedBytes(rejectedBudget(), 12);
  dispatch.mockRejectedValueOnce(failure);
  await expect(summarizeForSessionCompact("Summarize", {
    ...route, baseRequest, contextLimitTokens: 1_000_000, onToken: vi.fn(),
  })).rejects.toBe(failure);
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it("does not loop when a provider rejects the adjusted budget too", async () => {
  const baseRequest = { ...snapshot(420_000), model: "rejects-again" };
  dispatch.mockRejectedValue(rejectedBudget());
  await expect(summarizeForSessionCompact("Summarize", {
    ...route, baseRequest, contextLimitTokens: 1_000_000,
  })).rejects.toThrow(/max_tokens/);
  expect(dispatch).toHaveBeenCalledTimes(2);
});

it("retains the full compaction margin when the provider reports a larger prompt", async () => {
  const baseRequest = snapshot(420_000);
  const message = "max_tokens is too large. This model's maximum context length is 500000 tokens and your request has 470000 input tokens.";
  dispatch.mockRejectedValueOnce(Object.assign(new Error(message), { status: 400 }));
  await summarizeForSessionCompact("Summarize", { ...route, baseRequest, contextLimitTokens: 500_000 });
  expect(dispatch).toHaveBeenCalledTimes(2);
  expect(dispatch.mock.calls[1]![0].maxTokens).toBe(30_000 - COMPACTION_INPUT_SAFETY_TOKENS);
});

it("does not commit a truncated automatic quality retry", async () => {
  const replaySnapshot = snapshot(400_000);
  const automatic = createCompactionSummarizer({
    ...route, history: [...replaySnapshot.messages], state: { replaySnapshot }, currentContextLimitTokens: () => 1_000_000,
    toolsForSourceMessages: () => undefined, writeDelta: () => undefined,
  });
  dispatch.mockResolvedValueOnce({ ...route, text: "", finishReason: "stop" });
  const partial = `## Work done\n${"Reviewed file. ".repeat(80)}\n- Partial`;
  dispatch.mockResolvedValueOnce({ ...route, text: partial, finishReason: "length" });
  await expect(automatic("Summarize")).rejects.toThrow(/summary output limit.*original context retained/);
  expect(dispatch).toHaveBeenCalledTimes(2);
});

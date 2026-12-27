import { describe, expect, it, vi } from "vitest";
import { accountCompletionUsage } from "../../src/agent/turn/loop/completion-interpretation.js";
import { SessionUsageLedger, usageCacheHitRate } from "../../src/app/controllers/session-usage-ledger.js";
import { OperationUsageRecorder } from "../../src/llm/operation-usage.js";
import { observePromptCache, promptCacheReading } from "../../src/llm/prompt-cache-observation.js";
import { fingerprintFinalRequest } from "../../src/llm/request-fingerprint.js";
import type { ChatMessage, CompletionResult, SuccessfulRequestSnapshot, TokenUsage } from "../../src/types.js";
import { formatSessionUsage } from "../../src/ui-core/rendering/format-usage.js";

const route = { provider: "opencode-go", model: "glm-5.4" } as const;
const message = { role: "user", content: "private input" } as const;
const snapshot = (): SuccessfulRequestSnapshot => ({ ...route, messages: [message] });
const usage = (cachedPromptTokens: number): TokenUsage => ({
  promptTokens: 1000, completionTokens: 12, totalTokens: 1012, exact: true, cachedPromptTokens,
});

function completion(body: object, tokens?: TokenUsage): CompletionResult {
  const operation = new OperationUsageRecorder();
  operation.begin({
    ...route, mode: "stream", reason: "initial",
    requestFingerprint: fingerprintFinalRequest(route, JSON.stringify(body)),
  }).complete("success", tokens);
  return { ...route, text: "ok", usage: tokens, operationUsage: operation.snapshot() };
}

describe("cache observations", () => {
  it("logs a measured zero and compares against the immediately preceding request, including unknown usage", async () => {
    const audit = vi.fn().mockResolvedValue(undefined);
    const ports = {
      dispatchedRawRequestTokens: 0, dispatchedRequestRoute: undefined,
      emitTokenUsage: vi.fn(), emitDiscardedUsage: vi.fn(), audit,
    };
    const previousRequest = snapshot();
    const currentRequest = snapshot();
    await accountCompletionUsage({ ...ports, currentRequest: previousRequest }, completion({ messages: [message] }));
    expect(audit).not.toHaveBeenCalled();
    const messages = [message, { role: "assistant", content: "result" }];
    await accountCompletionUsage({ ...ports, previousRequest, currentRequest }, completion({ messages }, usage(0)));
    expect(audit).toHaveBeenCalledExactlyOnceWith("agent.prompt.cache", expect.objectContaining({
      prefix: "exact_append_eligible", priorItems: 1, sharedItems: 1, cacheReadTokens: 0, hitRatio: 0,
    }));
    expect(JSON.stringify(audit.mock.calls)).not.toMatch(/private input|[0-9a-f]{64}/);
    expect(promptCacheReading(currentRequest)).toEqual({ promptTokens: 1000, cachedPromptTokens: 0 });
    expect(promptCacheReading(snapshot())).toBeUndefined();
  });

  it("reports independent sibling changes and never advances the main baseline for a worker", () => {
    const main = snapshot();
    const first: ChatMessage[] = [];
    const second: ChatMessage[] = [];
    const start = completion({ messages: [message], tools: ["fs_read"] }, usage(800));
    for (const anchor of [main, first, second]) observePromptCache(start, undefined, anchor);
    const changed = completion({ messages: [message], tools: [] }, usage(20));
    expect(observePromptCache(changed, first, first)).toMatchObject({ divergence: "tools" });
    const rewrite = completion({ messages: [{ ...message, content: "changed" }], tools: ["fs_read"] }, usage(50));
    expect(observePromptCache(rewrite, second, second)).toMatchObject({ divergence: "history", sharedItems: 0 });
    expect(observePromptCache(start, main, snapshot())?.prefix).toBe("exact_append_eligible");
    expect(observePromptCache(changed, first, first)?.prefix).toBe("exact_append_eligible");
    expect(promptCacheReading(main)?.cachedPromptTokens).toBe(800);
  });

  it("does not pair cache counts with unknown or estimated prompt sizes", () => {
    for (const tokens of [{ ...usage(120), exact: false }, { ...usage(120), promptTokensKnown: false as const }]) {
      const anchor = snapshot();
      const event = observePromptCache(completion({ messages: [message] }, tokens), undefined, anchor);
      expect(event?.hitRatio).toBeUndefined();
      expect(promptCacheReading(anchor)).toBeUndefined();
    }
  });

  it("displays the latest main reading separately from the weighted total, without persisting a stale step", () => {
    const ledger = new SessionUsageLedger();
    const main = snapshot();
    observePromptCache(completion({ messages: [message] }, usage(995)), undefined, main);
    ledger.record(usage(995), route.provider, route.model);
    ledger.record(usage(0), route.provider, route.model, undefined, "child");
    const report = ledger.report(promptCacheReading(main));
    const text = formatSessionUsage(report, { sessionId: "fixture" });
    expect(text).toContain("Latest main request: 99.5% cache hit (995 of 1,000 input tokens)");
    expect(usageCacheHitRate(report.totals)).toBe(0.4975);
    const restored = new SessionUsageLedger();
    restored.restore(ledger.persist());
    expect(restored.report().latestMainCache).toBeUndefined();
  });
});

import { expect, it } from "vitest";
import type { ChatMessage, CompletionRequest, ProviderId } from "../../src/types.js";
import { buildSummaryRequest } from "../../src/agent/compaction/summary-request.js";
import { compactMessagesWithSummary } from "../../src/agent/context-manager.js";
import { createCompactionRequestEstimator } from "../../src/agent/turn/compaction-request-estimator.js";
import { refreshTurnEndReminder } from "../../src/agent/turn/turn-completion.js";
import { successfulRequestSnapshot } from "../../src/llm/routing/attempt-request.js";
import { withSessionAffinity } from "../../src/llm/session-affinity.js";
import { getToolDefinitions } from "../../src/tools/definitions.js";
import { expectWirePrefix, wirePrefix } from "./wire-prefix.js";

const summary = "## Work done\nReviewed the package metadata.\n## Current state and next steps\nContinue with the last open check.";

function priorRequest(provider: ProviderId, model: string, output: string): CompletionRequest {
  const messages: ChatMessage[] = [
    { role: "system", content: "Stable system instructions" },
    { role: "user", content: "Verify the package." },
  ];
  refreshTurnEndReminder(messages, true);
  for (let index = 0; index < 48; index++) {
    const id = `call_${index}`;
    messages.push({
      role: "assistant", content: "", reasoningBlock: { text: "private".repeat(650) },
      toolCalls: [{ id, name: "fs.read", args: { path: `${index}.ts` } }],
    }, { role: "tool", toolCallId: id, name: "fs.read", content: `${index} ${output}`, ok: true });
  }
  return {
    provider, model, messages, tools: getToolDefinitions(), toolChoice: "auto", parallelToolCalls: true,
    thinking: { enabled: true, effort: "medium" },
  };
}

it.each([
  ["codex", "gpt-6.1-sol", "responses"],
  ["openai", "gpt-4o-mini", "chat"],
  ["gemini", "gemini-2.5-pro", "gemini"],
  ["anthropic", "claude-sonnet-4-5", "anthropic"],
] as const)("keeps %s wire prefixes across both bounded summary paths and resumed rounds", async (provider, model, route) => {
  await withSessionAffinity("compact-and-continue", async () => {
    for (const partial of [true, false]) {
      const request = priorRequest(provider, model, partial ? "output ".repeat(600) : "small output");
      const original = structuredClone(request);
      const requestSettings = successfulRequestSnapshot(provider, model, request);
      const result = await compactMessagesWithSummary(request.messages, async (prompt, stage) => {
        const sourceMessages = stage!.sourceMessages!;
        expect(sourceMessages.length).toBeGreaterThan(10);
        expect(sourceMessages.length).toBeLessThan(request.messages.length);
        const sent = buildSummaryRequest({
          provider, model, systemContent: "unused", prompt, sourceMessages, requestSettings, maxTokens: 12_288,
        });
        const prefix = { ...request, messages: request.messages.slice(0, sourceMessages.length) };
        expectWirePrefix(prefix, original, route);
        expectWirePrefix(prefix, sent, route);
        return summary;
      }, { budgetTokens: 0, singlePassInputBudgetTokens: 40_000, singleAdmission: true, preserveActiveTurn: true });
      expect(result.strategy).toBe(partial ? "emergency_prefix_slice" : "single");
      expect(request).toEqual(original);
      const resumed = { ...request, messages: result.messages };
      refreshTurnEndReminder(resumed.messages, true);
      expect(wirePrefix(resumed, route).header).toBe(wirePrefix(original, route).header);
      const first = structuredClone(resumed);
      const estimate = createCompactionRequestEstimator({
        provider: () => provider, model: () => model, selectTools: () => request.tools, thinking: () => request.thinking,
      });
      expect(estimate(resumed.messages)).toBeGreaterThan(0);
      expect(resumed).toEqual(first);
      resumed.messages.push({ role: "assistant", content: "Progress ".repeat(4_000) });
      refreshTurnEndReminder(resumed.messages, true);
      expectWirePrefix(first, resumed, route);
    }
  });
});

import { join } from "node:path";
import { tmpdir } from "node:os";
import { beforeEach, expect, it, vi } from "vitest";
import type { ChatMessage, CompletionRequest, CompletionResult, ProviderId } from "../../src/types.js";
import { compactMessagesWithSummary, isCompactionMemoryMessage } from "../../src/agent/context-manager.js";
import { successfulRequestSnapshot } from "../../src/llm/routing/attempt-request.js";
import { wirePrefix } from "./wire-prefix.js";
import { withSessionAffinity } from "../../src/llm/session-affinity.js";
import { getToolDefinitions } from "../../src/tools/definitions.js";

const { complete } = vi.hoisted(() => ({ complete: vi.fn<(request: CompletionRequest) => Promise<CompletionResult>>() }));
vi.mock("../../src/llm/router.js", () => ({ completeWithProvider: complete, streamWithProvider: vi.fn() }));
const { executeCompactionSummary } = await import("../../src/agent/compaction-executor.js");

const summary = "## Active goal\nContinue the API assessment.\n\n## Context gathered\nThe API domain guide was read before assessing the tenant boundary.\n\n## Current state and next steps\nValidate the remaining tenant-isolation hypothesis using controlled fixtures.";

function initialRequest(provider: ProviderId, model: string): CompletionRequest {
  const file = join(tmpdir(), "cache-prefix-skill", "clai-superman-skill", "SKILL.md");
  const reference = join(tmpdir(), "cache-prefix-skill", "clai-superman-skill", "references", "web-api.md");
  const messages: ChatMessage[] = [
    { role: "system", content: "Stable agent instructions, tools and environment" },
    { role: "user", content: "Assess the API tenant boundary." },
    { role: "assistant", content: "", toolCalls: [{ id: "load", name: "skill.load", args: { name: "clai-superman-skill" } }] },
    { role: "tool", toolCallId: "load", name: "skill.load", ok: true, content: `skill: clai-superman-skill [bundled/clai]\nfile: ${file}\n\n---\n\nFull skill body.` },
    { role: "assistant", content: "", toolCalls: [{ id: "guide", name: "fs.read", args: { path: reference } }] },
    { role: "tool", toolCallId: "guide", name: "fs.read", ok: true, content: "Full domain reference." },
    { role: "assistant", content: "The boundary is mapped." },
    { role: "user", content: "Continue with the remaining hypothesis." },
  ];
  return { provider, model, messages, tools: getToolDefinitions(), thinking: { enabled: true, effort: "high" }, temperature: 0.7, toolChoice: "auto", parallelToolCalls: true };
}

beforeEach(() => {
  complete.mockReset().mockImplementation(async request => ({ provider: request.provider!, model: request.model!, text: summary, finishReason: "stop" }));
});

it.each([
  ["anthropic", "claude-sonnet-4-5", "anthropic"],
  ["gemini", "gemini-2.5-pro", "gemini"],
  ["openai", "gpt-4o-mini", "chat"],
  ["nvidia", "openai/gpt-oss-20b", "chat"],
  ["tokenharbor", "kimi-k3", "chat"],
  ["openai", "gpt-4o-mini", "responses"],
  ["codex", "gpt-6.1-sol", "responses"],
] as const)("preserves the serialized %s normal→compaction prefix (%s, %s) with skill recovery over three rounds", async (provider, model, route) => {
  await withSessionAffinity("skill-compaction-prefix", async () => {
    let request = initialRequest(provider, model);
    for (let round = 0; round < 3; round += 1) {
      const original = structuredClone(request);
      const snapshot = successfulRequestSnapshot(provider, model, request);
      const history: ChatMessage[] = [...request.messages, { role: "assistant", content: "The current probe is complete." }];
      const result = await compactMessagesWithSummary(history, (prompt, stage) => executeCompactionSummary({
        provider, model, systemContent: "Not a replacement for the stable system", prompt,
        sourceMessages: stage?.sourceMessages, history, baseRequest: snapshot, maxTokens: 12_288,
        stream: false, qualityRetry: false, retryOnTruncation: false, retryOnRequestShapeRejection: false,
      }), { budgetTokens: 0, singleAdmission: true, forceDirectSinglePass: true });
      expect(complete).toHaveBeenCalledTimes(round + 1);
      const sent = complete.mock.calls[round]![0];
      expect(sent.messages.slice(0, snapshot.messages.length)).toEqual(snapshot.messages);
      expect(sent.tools).toEqual(request.tools);
      expect(sent.thinking).toEqual(request.thinking);
      const normalWire = wirePrefix(request, route);
      const compactionWire = wirePrefix(sent, route);
      expect(compactionWire.header).toBe(normalWire.header);
      expect(compactionWire.timeline.slice(0, normalWire.timeline.length)).toEqual(normalWire.timeline);
      const memory = result.messages.find(isCompactionMemoryMessage)!;
      expect(memory.compaction?.skills?.[0]?.resources).toEqual(["references/web-api.md"]);
      expect(memory.content.match(/## Skill recovery after compaction/g)).toHaveLength(1);
      expect(request).toEqual(original);
      request = { ...request, messages: JSON.parse(JSON.stringify([...result.messages, { role: "user", content: `Continue round ${round + 1}.` }])) };
    }
  });
});

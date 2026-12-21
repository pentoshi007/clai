import { expect } from "vitest";
import type { CompletionRequest } from "../../src/types.js";
import { buildAnthropicBody } from "../../src/llm/anthropic.js";
import { geminiBody } from "../../src/llm/gemini.js";
import { buildChatBody } from "../../src/llm/wire/chat-body.js";
import { buildResponsesBody } from "../../src/llm/responses-request.js";
import { codexConfigFor } from "../../src/llm/codex-config.js";
import { META_STREAM_TERMINAL } from "../../src/llm/stream-terminal.js";

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export interface Prefix {
  readonly header: string;
  readonly timeline: readonly string[];
}

export type Route = "anthropic" | "gemini" | "chat" | "responses";

function withoutCacheMarkers(value: Json): Json {
  if (Array.isArray(value)) return value.map(withoutCacheMarkers);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== "cache_control")
    .map(([key, child]) => [key, withoutCacheMarkers(child)]));
}

export function wirePrefix(request: CompletionRequest, route: Route): Prefix {
  if (route === "anthropic") {
    const body: { system: Json; tools: Json; thinking: Json; tool_choice: Json; messages: Array<{ role: string; content: string | Json[] }> } = JSON.parse(buildAnthropicBody(request, false));
    return {
      header: JSON.stringify([body.system, body.tools, body.thinking, body.tool_choice]),
      timeline: body.messages.flatMap(message => {
        const parts = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
        return parts.map(part => JSON.stringify([message.role, withoutCacheMarkers(part)]));
      }),
    };
  }
  if (route === "gemini") {
    const body: { systemInstruction: Json; tools: Json; toolConfig: Json; contents: Array<{ role: string; parts: Json[] }> } = JSON.parse(geminiBody(request));
    return {
      header: JSON.stringify([body.systemInstruction, body.tools, body.toolConfig]),
      timeline: body.contents.flatMap(message => message.parts.map(part => JSON.stringify([message.role, part]))),
    };
  }
  if (route === "responses") {
    const config = request.provider === "codex" ? codexConfigFor({ accessToken: "fixture", accountId: "fixture" }) : {
      baseUrl: "https://api.openai.com/v1", providerId: "openai" as const, displayName: "OpenAI",
      artifactDialect: "openai-compatible" as const, terminalPolicy: META_STREAM_TERMINAL, instructionsField: "leading-instructions" as const,
      buildHeaders: () => ({}), reasoningPayload: () => undefined, bodyExtras: () => ({}),
    };
    const body: { instructions: Json; tools: Json; prompt_cache_key: Json; input: Json[] } = JSON.parse(buildResponsesBody(config, { ...request, stream: false }));
    return { header: JSON.stringify([body.instructions, body.tools, body.prompt_cache_key]), timeline: body.input.map(part => JSON.stringify(part)) };
  }
  const body: { tools: Json; prompt_cache_key: Json; messages: Json[] } = JSON.parse(buildChatBody({ ...request, providerId: request.provider, stream: false }));
  return { header: JSON.stringify([body.tools, body.prompt_cache_key]), timeline: body.messages.map(part => JSON.stringify(withoutCacheMarkers(part))) };
}

export function expectWirePrefix(earlier: CompletionRequest, later: CompletionRequest, route: Route): void {
  const before = wirePrefix(earlier, route);
  const after = wirePrefix(later, route);
  expect(after.header).toBe(before.header);
  expect(before.timeline.length).toBeGreaterThan(0);
  expect(after.timeline.slice(0, before.timeline.length)).toEqual(before.timeline);
  expect(later.toolChoice).toEqual(earlier.toolChoice);
  expect(later.thinking).toEqual(earlier.thinking);
  expect(later.parallelToolCalls).toBe(earlier.parallelToolCalls);
}

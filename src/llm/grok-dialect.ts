import type { ReasoningPreference } from "../types.js";
import { cacheAffinityKey, sessionCacheAffinityKey } from "./cache-affinity.js";
import { effectiveThinkingEffort } from "./capabilities.js";
import type { GrokProviderId } from "./grok-family.js";
import type { ResponsesBodyExtrasContext, ResponsesDialectConfig } from "./responses-config.js";
import { currentSessionAffinity } from "./session-affinity.js";
import { META_STREAM_TERMINAL } from "./stream-terminal.js";

export interface GrokDialectOptions {
  readonly providerId: GrokProviderId;
  readonly displayName: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly clientHeaders?: ((cacheKey: string | undefined) => Record<string, string>) | undefined;
}

function grokReasoning(provider: GrokProviderId, model: string, reasoning: ReasoningPreference | undefined): Record<string, unknown> | undefined {
  const effort = effectiveThinkingEffort(provider, model, reasoning);
  return effort === undefined ? undefined : { effort };
}

function grokCacheKey(provider: GrokProviderId, model: string, { messages }: ResponsesBodyExtrasContext): string {
  const session = currentSessionAffinity();
  return session ? sessionCacheAffinityKey(session) : cacheAffinityKey(provider, model, messages);
}

export function grokDialect({ providerId, displayName, baseUrl, model, clientHeaders }: GrokDialectOptions): ResponsesDialectConfig {
  return {
    baseUrl,
    providerId,
    displayName,
    artifactDialect: "openai-compatible",
    terminalPolicy: META_STREAM_TERMINAL,
    finishOnTerminalEvent: true,
    redirect: "error",
    forwardSessionAffinity: false,
    reasoningContent: true,
    buildHeaders: (auth, accept, context) => ({
      "content-type": "application/json",
      accept,
      authorization: `Bearer ${auth.apiKey}`,
      ...clientHeaders?.(context && grokCacheKey(providerId, model, context)),
    }),
    reasoningPayload: (reasoning) => grokReasoning(providerId, model, reasoning),
    bodyExtras: (context) => ({
      store: false,
      include: ["reasoning.encrypted_content"],
      prompt_cache_key: grokCacheKey(providerId, model, context),
    }),
  };
}

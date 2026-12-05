import type { CompletionRequest, ReasoningPreference } from "../types.js";
import { cacheAffinityKey, sessionCacheAffinityKey } from "./cache-affinity.js";
import { effectiveThinkingEffort } from "./capabilities.js";
import { grokConnection, listGrokModels, withGrokModelMetadata } from "./grok-catalog.js";
import { ProviderError } from "./http.js";
import { defaultModels, type LlmProvider, type ProviderAuth } from "./provider.js";
import { responsesComplete, responsesStream, type ResponsesDialectConfig } from "./responses-dialect.js";
import { assertResponsesShapedData } from "./responses-shape.js";
import { currentSessionAffinity } from "./session-affinity.js";
import { META_STREAM_TERMINAL } from "./stream-terminal.js";

function grokReasoning(reasoning: ReasoningPreference | undefined, model: string): Record<string, unknown> | undefined {
  const effort = effectiveThinkingEffort("grok", model, reasoning);
  return effort === undefined ? undefined : { effort };
}

function grokDialect(baseUrl: string, model: string): ResponsesDialectConfig {
  return {
    baseUrl,
    providerId: "grok",
    displayName: "Grok (xAI)",
    artifactDialect: "openai-compatible",
    terminalPolicy: META_STREAM_TERMINAL,
    finishOnTerminalEvent: true,
    redirect: "error",
    forwardSessionAffinity: false,
    reasoningContent: true,
    buildHeaders: (auth, accept) => ({
      "content-type": "application/json",
      accept,
      authorization: `Bearer ${auth.apiKey}`,
    }),
    reasoningPayload: (reasoning) => grokReasoning(reasoning, model),
    bodyExtras({ messages }) {
      const session = currentSessionAffinity();
      return {
        store: false,
        include: ["reasoning.encrypted_content"],
        prompt_cache_key: session ? sessionCacheAffinityKey(session) : cacheAffinityKey("grok", model, messages),
      };
    },
  };
}

function requestGrok(request: CompletionRequest, auth: ProviderAuth, onToken?: (token: string) => void) {
  request.signal?.throwIfAborted();
  const { apiKey, baseUrl } = grokConnection(auth);
  const model = request.model ?? defaultModels.grok;
  const config = grokDialect(baseUrl, model);
  return onToken
    ? responsesStream(config, request, { apiKey }, onToken, model)
    : responsesComplete(config, request, { apiKey }, model, assertResponsesShapedData);
}

function isGrokModelAccessError(error: unknown): boolean {
  if (!(error instanceof ProviderError)) return false;
  if (error.status === 403) return /\bmodel_not_allowed\b/.test(error.body ?? "");
  return error.status === 404 && /does not exist or your team\b[^\n]*does not have access to it/i.test(error.body ?? error.message);
}

export const grokProvider: LlmProvider = {
  id: "grok",
  displayName: "Grok (xAI)",
  defaultModel: defaultModels.grok,
  envVar: "XAI_API_KEY",
  reasoningStyle: "openai",
  validateKey: (key) => /^xai-[\w-]+$/.test(key.trim()),
  async ping(auth) {
    await listGrokModels(auth);
  },
  listModels: listGrokModels,
  withModelMetadata: withGrokModelMetadata,
  isKeyScopedError: isGrokModelAccessError,
  complete: (request, auth) => requestGrok(request, auth),
  stream: (request, auth, onToken) => requestGrok(request, auth, onToken),
};

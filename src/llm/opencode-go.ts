import type { CompletionRequest, CompletionResult } from "../types.js";
import { executeAnthropicComplete, executeAnthropicStream } from "./anthropic.js";
import { modelCatalogFacts } from "./capabilities.js";
import type { CatalogFacts } from "./catalog-facts.js";
import { executeGeminiComplete, executeGeminiStream } from "./gemini.js";
import {
  ProviderError,
  openAiCompatibleComplete,
  openAiCompatibleStream,
  toCompletionResult,
} from "./http.js";
import {
  listOpenCodeGoModels,
  opencodeGoApiBase,
  opencodeGoConnection,
  opencodeGoHeaders,
  opencodeGoWireApi,
  withOpenCodeGoModelMetadata,
  type OpenCodeGoConnection,
} from "./opencode-go-catalog.js";
import {
  buildOpenCodeGoAnthropicBody,
  opencodeGoGeminiThinkingConfig,
  opencodeGoResponsesConfig,
} from "./opencode-go-wire.js";
import {
  defaultModels,
  type LlmProvider,
  type ProviderAuth,
} from "./provider.js";
import { responsesComplete, responsesStream } from "./responses-dialect.js";
import { assertResponsesShapedData } from "./responses-shape.js";

const DISPLAY_NAME = "OpenCode Go";

function factsFor(model: string): CatalogFacts | undefined {
  return modelCatalogFacts("opencode-go", model);
}

function chatOptions(
  connection: OpenCodeGoConnection,
  model: string,
  request: CompletionRequest,
  facts: CatalogFacts | undefined,
) {
  return {
    provider: DISPLAY_NAME,
    providerId: "opencode-go" as const,
    baseUrl: opencodeGoApiBase(connection, "chat-completions", facts),
    apiKey: connection.apiKey,
    model,
    messages: request.messages,
    maxTokens: request.maxTokens,
    temperature: request.temperature,
    signal: request.signal,
    purpose: request.purpose,
    reasoning: request.thinking,
    reasoningStyle: "openai" as const,
    tools: request.tools,
    toolChoice: request.toolChoice,
    parallelToolCalls: request.parallelToolCalls,
    headers: opencodeGoHeaders(connection.apiKey),
    forwardSessionAffinity: false,
    wireApi: "chat-completions" as const,
    reasoningArtifactReplayObserver: request.onReasoningArtifactReplayDecision,
    ...(request.forceReasoningReplay ? { forceReasoningReplay: true } : {}),
  };
}

async function requestOpenCodeGo(
  request: CompletionRequest,
  auth: ProviderAuth,
  onToken?: (token: string) => void,
): Promise<CompletionResult> {
  request.signal?.throwIfAborted();
  const connection = opencodeGoConnection(auth);
  const model = request.model ?? defaultModels["opencode-go"];
  const facts = factsFor(model);
  const wire = facts?.wireApi ?? opencodeGoWireApi(model);
  const scopedRequest: CompletionRequest = {
    ...request,
    provider: "opencode-go",
    model,
  };
  switch (wire) {
    case "responses": {
      const config = opencodeGoResponsesConfig(connection, model, facts);
      return onToken
        ? responsesStream(config, scopedRequest, { apiKey: connection.apiKey }, onToken, model)
        : responsesComplete(
            config,
            scopedRequest,
            { apiKey: connection.apiKey },
            model,
            assertResponsesShapedData,
          );
    }
    case "anthropic-messages": {
      const baseUrl = opencodeGoApiBase(connection, "anthropic-messages", facts);
      const headers = {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        ...opencodeGoHeaders(connection.apiKey),
      };
      const options = {
        bodyBuilder: buildOpenCodeGoAnthropicBody,
        forwardSessionAffinity: false,
      };
      return onToken
        ? executeAnthropicStream(
            scopedRequest,
            { apiKey: connection.apiKey, baseUrl },
            onToken,
            headers,
            options,
          )
        : executeAnthropicComplete(
            scopedRequest,
            { apiKey: connection.apiKey, baseUrl },
            headers,
            options,
          );
    }
    case "gemini-generate-content": {
      const baseUrl = opencodeGoApiBase(connection, "gemini-generate-content", facts);
      const headers = {
        "content-type": "application/json",
        ...opencodeGoHeaders(connection.apiKey),
      };
      const options = {
        provider: "opencode-go" as const,
        baseUrl,
        headers,
        apiKeyQuery: false,
        displayName: DISPLAY_NAME,
        forwardSessionAffinity: false,
        thinkingConfig: (
          reasoning: CompletionRequest["thinking"],
          modelID: string,
        ) => opencodeGoGeminiThinkingConfig(reasoning, modelID, facts),
      };
      return onToken
        ? executeGeminiStream(
            scopedRequest,
            { apiKey: connection.apiKey },
            onToken,
            options,
          )
        : executeGeminiComplete(scopedRequest, { apiKey: connection.apiKey }, options);
    }
    default: {
      const options = chatOptions(connection, model, scopedRequest, facts);
      if (onToken) {
        const payload = await openAiCompatibleStream({
          ...options,
          onToken,
          onToolCallDelta: request.onToolCallDelta,
          onStreamEvent: request.onStreamEvent,
        });
        return toCompletionResult("opencode-go", model, payload);
      }
      const payload = await openAiCompatibleComplete(options);
      return toCompletionResult("opencode-go", model, payload);
    }
  }
}

export const opencodeGoProvider: LlmProvider = {
  id: "opencode-go",
  displayName: DISPLAY_NAME,
  defaultModel: defaultModels["opencode-go"],
  envVar: "OPENCODE_API_KEY",
  reasoningStyle: "openai",
  validateKey: (key: string) => key.trim().length >= 8,
  async listModels(auth: ProviderAuth): Promise<string[]> {
    return listOpenCodeGoModels(auth);
  },
  async ping(auth: ProviderAuth): Promise<void> {
    await listOpenCodeGoModels(auth);
  },
  withModelMetadata: withOpenCodeGoModelMetadata,
  isKeyScopedError(error: unknown): boolean {
    if (!(error instanceof ProviderError)) return false;
    if (error.status === 403) {
      return /model_not_allowed|EntitlementError/i.test(error.body ?? error.message);
    }
    return false;
  },
  complete(
    request: CompletionRequest,
    auth: ProviderAuth,
  ): Promise<CompletionResult> {
    return requestOpenCodeGo(request, auth);
  },
  stream(
    request: CompletionRequest,
    auth: ProviderAuth,
    onToken: (token: string) => void,
  ): Promise<CompletionResult> {
    return requestOpenCodeGo(request, auth, onToken);
  },
};

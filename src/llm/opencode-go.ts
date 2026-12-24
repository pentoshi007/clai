import type { CompletionRequest, CompletionResult } from "../types.js";
import { executeAnthropicComplete, executeAnthropicStream } from "./anthropic.js";
import { effectiveThinkingEffort, modelCatalogFacts } from "./capabilities.js";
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
    redirect: "error" as const,
    forwardSessionAffinity: false,
    wireApi: "chat-completions" as const,
    reasoningArtifactReplayObserver: request.onReasoningArtifactReplayDecision,
    ...(request.forceReasoningReplay ? { forceReasoningReplay: true } : {}),
  };
}

const NO_TOOLS = { tools: undefined, toolChoice: undefined, parallelToolCalls: undefined };

function compatibleTools(request: CompletionRequest, choices: readonly string[] | undefined) {
  const choice = request.toolChoice;
  if (!choices || !choice) return {};
  if (typeof choice === "string") {
    if (choices.includes(choice)) return {};
    return choice === "none" ? NO_TOOLS : { toolChoice: "auto" as const };
  }
  if (choices.includes("tool")) return {};
  const tools = request.tools?.filter((tool) => tool.name === choice.name);
  const toolChoice = choices.includes("required") ? "required" as const : "auto" as const;
  return { tools, toolChoice };
}

function requestControls(request: CompletionRequest, model: string, facts: CatalogFacts | undefined) {
  const thinking = request.thinking;
  const effort = effectiveThinkingEffort("opencode-go", model, thinking);
  const limit = facts?.maxOutputTokens;
  const maxTokens = request.maxTokens;
  return {
    ...(facts?.tools === false ? NO_TOOLS : compatibleTools(request, facts?.toolChoices)),
    thinking: thinking && effort ? { ...thinking, effort } : thinking,
    maxTokens: limit && maxTokens ? Math.min(limit, maxTokens) : maxTokens,
  };
}

function requestMessages(
  connection: OpenCodeGoConnection,
  request: CompletionRequest,
  facts: CatalogFacts | undefined,
  onToken?: (token: string) => void,
) {
  const { apiKey } = connection;
  const auth = { apiKey, baseUrl: opencodeGoApiBase(connection, "anthropic-messages", facts) };
  const headers = {
    "content-type": "application/json",
    "anthropic-version": "2023-06-01",
    ...opencodeGoHeaders(apiKey),
  };
  const options = { bodyBuilder: buildOpenCodeGoAnthropicBody, forwardSessionAffinity: false };
  return onToken
    ? executeAnthropicStream(request, auth, onToken, headers, options)
    : executeAnthropicComplete(request, auth, headers, options);
}

function requestGenerateContent(
  connection: OpenCodeGoConnection,
  request: CompletionRequest,
  facts: CatalogFacts | undefined,
  onToken?: (token: string) => void,
) {
  const { apiKey } = connection;
  const options = {
    provider: "opencode-go" as const,
    baseUrl: opencodeGoApiBase(connection, "gemini-generate-content", facts),
    headers: { "content-type": "application/json", ...opencodeGoHeaders(apiKey) },
    apiKeyQuery: false,
    displayName: DISPLAY_NAME,
    forwardSessionAffinity: false,
    thinkingConfig: (reasoning: CompletionRequest["thinking"], model: string) =>
      opencodeGoGeminiThinkingConfig(reasoning, model, facts),
  };
  return onToken
    ? executeGeminiStream(request, { apiKey }, onToken, options)
    : executeGeminiComplete(request, { apiKey }, options);
}

async function requestOpenCodeGo(
  request: CompletionRequest,
  auth: ProviderAuth,
  onToken?: (token: string) => void,
): Promise<CompletionResult> {
  request.signal?.throwIfAborted();
  const connection = opencodeGoConnection(auth);
  const model = request.model ?? defaultModels["opencode-go"];
  const facts = modelCatalogFacts("opencode-go", model);
  const scoped: CompletionRequest = {
    ...request,
    provider: "opencode-go",
    model,
    ...requestControls(request, model, facts),
  };
  switch (facts?.wireApi) {
    case "responses": {
      const config = opencodeGoResponsesConfig(connection, model, facts);
      const credentials = { apiKey: connection.apiKey };
      return onToken
        ? responsesStream(config, scoped, credentials, onToken, model)
        : responsesComplete(config, scoped, credentials, model, assertResponsesShapedData);
    }
    case "anthropic-messages":
      return requestMessages(connection, scoped, facts, onToken);
    case "gemini-generate-content":
      return requestGenerateContent(connection, scoped, facts, onToken);
    default: {
      const options = chatOptions(connection, model, scoped, facts);
      const payload = onToken
        ? await openAiCompatibleStream({
            ...options,
            onToken,
            onToolCallDelta: request.onToolCallDelta,
            onStreamEvent: request.onStreamEvent,
          })
        : await openAiCompatibleComplete(options);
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

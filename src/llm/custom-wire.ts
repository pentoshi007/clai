import type { CompletionRequest, CompletionResult, ProviderId } from "../types.js";
import { anthropicMaxTokens, anthropicThinkingField, executeAnthropicComplete, executeAnthropicStream } from "./anthropic.js";
import { cachePolicyFields } from "./cache-policy-fields.js";
import { effectiveThinkingEffort, modelCatalogFacts } from "./capabilities.js";
import type { CustomConnection } from "./custom-catalog.js";
import { customReasoningStyle, endpointPrivacyHash } from "./custom-provider-profile.js";
import type { CustomProviderDef } from "./custom-providers.js";
import { isStreamOptionsUnsupportedError, openAiCompatibleComplete, openAiCompatibleStream, stripImagesFromMessages, toCompletionResult } from "./http.js";
import { recordControlRejection } from "./provider-profile.js";
import type { RequestPlanV1 } from "./request-plan.js";
import { responsesReasoningSummary, type ResponsesDialectConfig } from "./responses-config.js";
import { responsesComplete, responsesStream } from "./responses-dialect.js";
import { sessionFallbacks } from "./session-affinity.js";
import { streamAlreadyEmitted } from "./stream-progress.js";
import { CHAT_COMPLETIONS_STREAM_TERMINAL, META_STREAM_TERMINAL } from "./stream-terminal.js";
import { cachedMessagesBody } from "./wire/cached-messages.js";

type Request = CompletionRequest & { model: string; provider: ProviderId };
type OnToken = (token: string) => void;

function responsesConfig(def: CustomProviderDef, connection: CustomConnection, request: Request): ResponsesDialectConfig {
  const { provider, model } = request;
  const facts = modelCatalogFacts(provider, model);
  const cache = def.profile?.cache;
  const affinity = facts?.acceptedParameters?.includes("prompt_cache_key");
  const efforts = def.profile?.reasoning?.acceptedEfforts ?? facts?.reasoning?.supportedEfforts;
  return {
    baseUrl: connection.baseUrl,
    providerId: provider,
    displayName: def.displayName,
    artifactDialect: "openai-compatible",
    terminalPolicy: META_STREAM_TERMINAL,
    finishOnTerminalEvent: true,
    redirect: "error",
    reasoningContent: true,
    omitSampling: request.temperature === undefined,
    buildHeaders: (_auth, accept) => ({ "content-type": "application/json", accept, ...connection.headers }),
    reasoningPayload(reasoning) {
      if (!reasoning) return undefined;
      if (!reasoning.enabled || reasoning.effort === "none") {
        return Array.isArray(efforts) && efforts.includes("none") ? { effort: "none" } : undefined;
      }
      const { effort } = reasoning;
      return { effort, summary: responsesReasoningSummary(effort) };
    },
    bodyExtras: (context) => ({
      store: false,
      include: ["reasoning.encrypted_content"],
      ...cachePolicyFields({
        provider, model, messages: context.messages, purpose: context.purpose,
        policy: cache ? { ...cache, kind: cache.kind ?? "unknown" }
          : affinity ? { kind: "affinity-key", affinityField: "prompt_cache_key" } : { kind: "unknown" },
      }),
    }),
  };
}

function messageControls(plan: RequestPlanV1, model: string): Record<string, unknown> {
  const { reasoning, requestedMaxTokens, temperature } = plan.controls;
  const thinking = anthropicThinkingField(reasoning, model);
  const limit = plan.policy.limits.outputTokens ?? Infinity;
  const requested = requestedMaxTokens ?? anthropicMaxTokens(undefined, thinking);
  const max_tokens = Math.min(requested, limit);
  if (reasoning?.effort === "none" && plan.policy.reasoning.acceptedEfforts.includes("none")) {
    return { max_tokens, thinking: { type: "disabled" } };
  }
  if (!thinking) return { max_tokens, temperature };
  if (thinking.type === "adaptive" || plan.policy.reasoning.acceptedEfforts.length) {
    return { max_tokens, thinking: { type: "adaptive" }, output_config: { effort: reasoning?.effort } };
  }
  if (typeof thinking.budget_tokens === "number") {
    if (max_tokens <= 1024) return { max_tokens };
    thinking.budget_tokens = Math.min(thinking.budget_tokens, max_tokens - 1);
  }
  return { max_tokens, thinking };
}

function messages(def: CustomProviderDef, connection: CustomConnection, request: Request, onToken?: OnToken) {
  const { baseUrl, headers } = connection;
  const auth = { baseUrl };
  const customHeaders = { "content-type": "application/json", ...headers };
  const cache = def.profile?.cache?.kind !== "none-documented" && modelCatalogFacts(request.provider, request.model)?.cache?.explicit !== false;
  const options = {
    redirect: "error" as const,
    bodyBuilder: (input: CompletionRequest, stream: boolean, endpoint: string) =>
      cachedMessagesBody(request.provider, input, stream, endpoint, messageControls, cache),
  };
  return onToken
    ? executeAnthropicStream(request, auth, onToken, customHeaders, options)
    : executeAnthropicComplete(request, auth, customHeaders, options);
}

function thinkingFor(def: CustomProviderDef, model: string, requested: CompletionRequest["thinking"]) {
  if (!requested) return undefined;
  const provider = def.id as ProviderId;
  const configured = def.profile?.reasoning;
  const facts = modelCatalogFacts(provider, model);
  if (configured?.controlDialect === "none" || configured?.generation === "none" || facts?.reasoning?.supported === false) return undefined;
  if (!def.api) return requested;
  const effort = effectiveThinkingEffort(provider, model, requested);
  if (effort) return { ...requested, enabled: effort !== "none", effort };
  if (configured?.acceptedEfforts || Array.isArray(facts?.reasoning?.supportedEfforts)) return undefined;
  const budget = def.api === "anthropic-messages" && facts?.reasoning?.budget;
  return !facts || configured?.controlDialect || budget ? requested : undefined;
}

function requestFor(def: CustomProviderDef, input: CompletionRequest): Request {
  const provider = def.id as ProviderId;
  const model = input.model ?? def.defaultModel;
  const facts = modelCatalogFacts(provider, model);
  const profile = def.profile;
  const noTools = profile?.tools === "unsupported" || facts?.tools === false;
  const noImages = profile?.images === "unsupported" || (facts?.vision === false && profile?.images !== "supported");
  const limit = profile?.limits?.outputTokens ?? facts?.maxOutputTokens;
  return {
    ...input, provider, model,
    messages: noImages ? stripImagesFromMessages(input.messages) : input.messages,
    thinking: thinkingFor(def, model, input.thinking),
    ...(noTools ? { tools: undefined, toolChoice: undefined, parallelToolCalls: undefined } : {}),
    ...(limit && input.maxTokens ? { maxTokens: Math.min(limit, input.maxTokens) } : {}),
  };
}

export function createCustomWire(def: CustomProviderDef) {
  const rejected = sessionFallbacks(() => new Set<string>());
  const declared = def.profile?.streamOptions;
  const reasoningStyle = customReasoningStyle(def.profile);

  async function chat(connection: CustomConnection, request: Request, onToken?: OnToken) {
    const { baseUrl, apiKey, headers } = connection;
    const { provider: providerId, model } = request;
    const options = {
      responsesFirst: def.api === undefined,
      provider: def.displayName, providerId, baseUrl, apiKey, headers, model,
      redirect: "error" as const,
      messages: request.messages, maxTokens: request.maxTokens, temperature: request.temperature,
      signal: request.signal, purpose: request.purpose,
      reasoning: request.thinking, reasoningStyle,
      tools: request.tools, toolChoice: request.toolChoice, parallelToolCalls: request.parallelToolCalls,
      reasoningArtifactReplayObserver: request.onReasoningArtifactReplayDecision,
      ...(request.forceReasoningReplay ? { forceReasoningReplay: true } : {}),
      usageAliases: def.usageAliases,
    };
    if (!onToken) return openAiCompatibleComplete(options);
    const stream = (includeStreamUsage: boolean) => openAiCompatibleStream({
      ...options, onToken, onToolCallDelta: request.onToolCallDelta, onStreamEvent: request.onStreamEvent, includeStreamUsage,
      streamTerminal: def.profile?.terminal?.naturalEofAccepted
        ? { ...CHAT_COMPLETIONS_STREAM_TERMINAL, naturalEofAccepted: true } : undefined,
    });
    const route = `${connection.key}\0${model}`;
    const unsupported = rejected();
    const withUsage = declared !== "unsupported" && !unsupported.has(route);
    try {
      return await stream(withUsage);
    } catch (error) {
      if (!withUsage || streamAlreadyEmitted(error) || !isStreamOptionsUnsupportedError(error)) throw error;
      if (declared === "supported") {
        recordControlRejection({ provider: def.id, model, endpointHash: endpointPrivacyHash(baseUrl), field: "stream_options" });
        throw error;
      }
      unsupported.add(route);
      return stream(false);
    }
  }

  return async (connection: CustomConnection, input: CompletionRequest, onToken?: OnToken): Promise<CompletionResult> => {
    const request = requestFor(def, input);
    const { provider, model } = request;
    if (def.api === "anthropic-messages") return messages(def, connection, request, onToken);
    if (def.api === "responses") {
      const config = responsesConfig(def, connection, request);
      return onToken
        ? responsesStream(config, request, connection, onToken, model)
        : responsesComplete(config, request, connection, model);
    }
    return toCompletionResult(provider, model, await chat(connection, request, onToken));
  };
}

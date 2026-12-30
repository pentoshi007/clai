import type { CompletionRequest, CompletionResult } from "../../types.js";
import { anthropicMaxTokens, executeAnthropicComplete, executeAnthropicStream } from "../anthropic.js";
import { cacheAffinityKey, sessionCacheAffinityKey } from "../cache-affinity.js";
import { effectiveThinkingEffort, modelCatalogFacts } from "../capabilities.js";
import { unrecordedTransportStorage } from "../generation-context.js";
import { openAiCompatibleComplete, openAiCompatibleStream, toCompletionResult } from "../http.js";
import type { ResponsesDialectConfig } from "../responses-config.js";
import { responsesComplete, responsesStream } from "../responses-dialect.js";
import { assertResponsesShapedData } from "../responses-shape.js";
import { sessionAffinityIdentity } from "../session-affinity.js";
import { META_STREAM_TERMINAL } from "../stream-terminal.js";
import { cachedMessagesBody } from "../wire/cached-messages.js";
import type { Connection } from "./catalog.js";
import { acceptsCacheKey } from "./profile.js";
import { gateways, type GatewayId } from "./registry.js";
import { gatewayWire } from "./routes.js";

type Request = CompletionRequest & { model: string };
type OnToken = (token: string) => void;

function sessionKey(id: GatewayId, request: Request): string {
  const session = sessionAffinityIdentity() ?? cacheAffinityKey(id, request.model, request.messages);
  const scope = unrecordedTransportStorage.getStore() ? "preflight" : request.purpose === "auxiliary" ? "auxiliary" : "main";
  return sessionCacheAffinityKey(`${id}:${session}:${scope}`);
}

function sessionHeaders(id: GatewayId, key: string): Record<string, string> {
  if (id === "commandcode") return { "CommandCode-Session-Id": key };
  if (id === "fireworks-nexus") return { "x-session-affinity": key, "x-prompt-cache-isolation-key": key };
  return { "x-session-id": key };
}

function responsesConfig(id: GatewayId, connection: Connection, request: Request): ResponsesDialectConfig {
  const key = sessionKey(id, request);
  const { model } = request;
  return {
    baseUrl: connection.baseUrl,
    providerId: id,
    displayName: gateways[id].displayName,
    artifactDialect: "openai-compatible",
    terminalPolicy: META_STREAM_TERMINAL,
    finishOnTerminalEvent: true,
    redirect: "error",
    forwardSessionAffinity: false,
    reasoningContent: true,
    systemRole: "developer",
    instructionsField: "leading-instructions",
    omitSampling: request.temperature === undefined,
    buildHeaders: (_auth, accept) => ({
      "content-type": "application/json",
      authorization: `Bearer ${connection.apiKey}`,
      accept,
      ...sessionHeaders(id, key),
    }),
    reasoningPayload: (thinking) => {
      const effort = effectiveThinkingEffort(id, model, thinking);
      if (effort === "none") return { effort };
      if (!effort && !modelCatalogFacts(id, model)?.reasoning?.supported) return undefined;
      return { ...(effort ? { effort } : {}), summary: "auto" };
    },
    bodyExtras: () => ({
      store: false,
      ...(acceptsCacheKey(id, "responses") ? { prompt_cache_key: key } : {}),
      ...(id !== "tarka" ? { include: ["reasoning.encrypted_content"] } : {}),
    }),
  };
}

function messagesRequest(id: GatewayId, connection: Connection, request: Request, onToken?: OnToken) {
  const headers = {
    "content-type": "application/json",
    "anthropic-version": "2023-06-01",
    authorization: `Bearer ${connection.apiKey}`,
    ...sessionHeaders(id, sessionKey(id, request)),
  };
  const options = {
    forwardSessionAffinity: false,
    redirect: "error" as const,
    bodyBuilder: (input: CompletionRequest, stream: boolean, endpoint: string) =>
      cachedMessagesBody(id, input, stream, endpoint, (plan, model) => {
        const requested = anthropicMaxTokens(plan.controls.requestedMaxTokens, undefined);
        const max_tokens = Math.min(requested, plan.policy.limits.outputTokens ?? requested);
        const effort = effectiveThinkingEffort(id, model, plan.controls.reasoning);
        if (effort === "none") return { max_tokens, thinking: { type: "disabled" } };
        if (!effort) return { max_tokens, temperature: input.temperature };
        return { max_tokens, thinking: { type: "adaptive", display: "summarized" }, output_config: { effort } };
      }),
  };
  return onToken
    ? executeAnthropicStream(request, connection, onToken, headers, options)
    : executeAnthropicComplete(request, connection, headers, options);
}

async function chatRequest(id: GatewayId, connection: Connection, request: Request, onToken?: OnToken) {
  const key = sessionKey(id, request);
  const options = {
    ...connection,
    provider: gateways[id].displayName,
    providerId: id,
    model: request.model,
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
    headers: sessionHeaders(id, key),
    bodyExtras: {
      ...(acceptsCacheKey(id, "chat-completions", modelCatalogFacts(id, request.model)) ? { prompt_cache_key: key } : {}),
      ...(id === "fireworks-nexus" ? { prompt_cache_isolation_key: key, perf_metrics_in_response: true } : {}),
    },
    redirect: "error" as const,
    forwardSessionAffinity: false,
    wireApi: "chat-completions" as const,
    reasoningArtifactReplayObserver: request.onReasoningArtifactReplayDecision,
    ...(request.forceReasoningReplay ? { forceReasoningReplay: true } : {}),
  };
  const payload = onToken
    ? await openAiCompatibleStream({ ...options, onToken, onToolCallDelta: request.onToolCallDelta, onStreamEvent: request.onStreamEvent })
    : await openAiCompatibleComplete(options);
  return toCompletionResult(id, request.model, payload);
}

export function gatewayRequest(id: GatewayId, connection: Connection, request: Request, onToken?: OnToken): Promise<CompletionResult> {
  const { model, thinking, maxTokens } = request;
  const facts = modelCatalogFacts(id, model);
  const effort = effectiveThinkingEffort(id, model, thinking);
  const scoped = {
    ...request,
    thinking: effort ? { enabled: effort !== "none", effort } : undefined,
    maxTokens: facts?.maxOutputTokens && maxTokens ? Math.min(facts.maxOutputTokens, maxTokens) : maxTokens,
    ...(facts?.tools === false ? { tools: undefined, toolChoice: undefined, parallelToolCalls: undefined } : {}),
  };
  switch (gatewayWire(id, model, facts)) {
    case "anthropic-messages":
      return messagesRequest(id, connection, scoped, onToken);
    case "responses": {
      const config = responsesConfig(id, connection, scoped);
      return onToken
        ? responsesStream(config, scoped, connection, onToken, model)
        : responsesComplete(config, scoped, connection, model, assertResponsesShapedData);
    }
    case "chat-completions":
      return chatRequest(id, connection, scoped, onToken);
  }
}

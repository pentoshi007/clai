import type { CompletionRequest, CompletionResult, ReasoningPreference } from "../types.js";
import { zenClientHeaders } from "./free-client.js";
import type { ProviderAuth } from "./provider.js";
import { isZenSavantFreeModel } from "./provider-identity.js";
import {
  mapResponsesEffort,
  responsesReasoningSummary,
  responsesStream,
  type ResponsesDialectConfig,
} from "./responses-dialect.js";
import { clampEffortToRoute } from "./route-dialect-registry.js";
import { META_STREAM_TERMINAL } from "./stream-terminal.js";
import { singleLeadingSystemMessages } from "./system-messages.js";

export const ZEN_REQUEST_BASE_URL = "https://opencode.ai/inference/v1";

export const ZEN_SAVANT_REASONING = {
  supported: true,
  mandatory: true,
  defaultEffort: "high",
  supportedEfforts: ["low", "high", "max"],
} as const;

function zenResponsesHeaders(
  auth: ProviderAuth,
  accept: "application/json" | "text/event-stream",
): Record<string, string> {
  return {
    "content-type": "application/json",
    accept,
    ...zenClientHeaders(auth.apiKey),
  };
}

function zenReasoningPayload(
  reasoning: ReasoningPreference | undefined,
): Record<string, unknown> | undefined {
  if (!reasoning?.enabled) return undefined;
  const effort = mapResponsesEffort(reasoning.effort ?? "medium");
  return { effort, summary: responsesReasoningSummary(effort) };
}

const ZEN_RESPONSES_CONFIG: ResponsesDialectConfig = {
  baseUrl: ZEN_REQUEST_BASE_URL,
  instructionsField: "instructions",
  providerId: "free",
  displayName: "Free",
  artifactDialect: "openai-compatible",
  terminalPolicy: META_STREAM_TERMINAL,
  buildHeaders: zenResponsesHeaders,
  reasoningPayload: zenReasoningPayload,
  bodyExtras: () => ({
    store: false,
    include: ["reasoning.encrypted_content"],
  }),
};

const SAVANT_RESPONSES_CONFIG: ResponsesDialectConfig = {
  ...ZEN_RESPONSES_CONFIG,
  baseUrl: "https://opencode.ai/inference/openai/v1",
  finishOnTerminalEvent: true,
  omitSampling: true,
  omitParallelToolCalls: true,
  reasoningContent: true,
  reasoningPayload: (reasoning) => reasoning?.enabled
    ? { effort: clampEffortToRoute(reasoning.effort, ZEN_SAVANT_REASONING.supportedEfforts) }
    : undefined,
};

export function zenResponsesConfig(model: string): ResponsesDialectConfig | undefined {
  if (isZenSavantFreeModel(model)) return SAVANT_RESPONSES_CONFIG;
  return /muse-spark/i.test(model) ? ZEN_RESPONSES_CONFIG : undefined;
}

export async function zenResponsesCompletion(
  config: ResponsesDialectConfig,
  request: CompletionRequest,
  auth: ProviderAuth,
  model: string,
  onToken: (token: string) => void,
): Promise<CompletionResult> {
  const wireRequest = config === SAVANT_RESPONSES_CONFIG
    ? { ...request, messages: singleLeadingSystemMessages(request.messages) }
    : request;
  const result = await responsesStream(config, wireRequest, auth, onToken, model);
  const suppressTools = !request.tools?.length || request.toolChoice === "none";
  return { ...result, toolCalls: suppressTools ? undefined : result.toolCalls };
}

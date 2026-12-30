import type {
  ChatMessage,
  CompletionRequest,
  CompletionRequestPurpose,
  ProviderId,
  ReasoningArtifactDialect,
  ReasoningPreference,
} from "../types.js";
import type { ProviderAuth } from "./provider.js";
import type { StreamTerminalPolicy } from "./stream-terminal.js";

export type ResponsesAccept = "application/json" | "text/event-stream";

export interface ResponsesBodyExtrasContext {
  readonly model: string;
  readonly messages: readonly ChatMessage[];
  readonly purpose: CompletionRequestPurpose | undefined;
  readonly reasoningEnabled: boolean;
  readonly parallelToolCalls?: boolean | undefined;
}

export interface ResponsesDialectConfig {
  readonly baseUrl: string;
  readonly providerId: ProviderId;
  readonly displayName: string;
  readonly artifactDialect: ReasoningArtifactDialect;
  readonly terminalPolicy: StreamTerminalPolicy;
  readonly redirect?: RequestRedirect | undefined;
  readonly forwardSessionAffinity?: boolean | undefined;
  readonly reasoningContent?: boolean | undefined;
  readonly omitSampling?: boolean | undefined;
  readonly maxTokensField?: "max_tokens" | "omit" | undefined;
  readonly omitParallelToolCalls?: boolean | undefined;
  readonly toolStrict?: boolean | undefined;
  readonly functionCallItemIds?: boolean | undefined;
  readonly instructionsField?: "instructions" | "leading-instructions" | "input" | undefined;
  readonly systemRole?: "developer" | "system" | undefined;
  readonly finishOnTerminalEvent?: boolean | undefined;
  readonly outputBudgetFromUsage?: boolean | undefined;
  encodeBody?(request: CompletionRequest, model: string, stream: boolean): string;
  buildHeaders(
    auth: ProviderAuth,
    accept: ResponsesAccept,
    context?: ResponsesBodyExtrasContext | undefined,
  ): Record<string, string>;
  reasoningPayload(
    reasoning: ReasoningPreference | undefined,
    model?: string,
  ): Record<string, unknown> | undefined;
  bodyExtras(context: ResponsesBodyExtrasContext): Record<string, unknown>;
  finalizeBody?(
    body: Record<string, unknown>,
    context: ResponsesBodyExtrasContext,
  ): Record<string, unknown>;
}

export function mapResponsesEffort(effort: string): string {
  if (effort === "none" || effort === "minimal") return "minimal";
  if (effort === "max" || effort === "xhigh") return "xhigh";
  if (effort === "low") return "low";
  if (effort === "high") return "high";
  return "medium";
}

export function responsesReasoningSummary(effort: string): string {
  if (effort === "max" || effort === "xhigh" || effort === "high") return "detailed";
  if (effort === "medium") return "concise";
  return "auto";
}

export function resolveResponsesUrl(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (/\/responses$/i.test(clean)) return clean;
  return `${clean}/responses`;
}

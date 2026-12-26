import type {
  ChatMessage,
  Mode,
  ProviderId,
  ReasoningPreference,
  SuccessfulRequestSnapshot,
} from "../../types.js";
import { materializeHistoryImages } from "../../store/history.js";
import { resolveTurnInput } from "../../attachments/service.js";
import { imageBudgetFor } from "../../attachments/image-content.js";
import { imagePayloadBytes, imageRetentionLimits } from "../../attachments/image-retention.js";
import type { PreviousTurnSignal, RunTurnRequest } from "../ports/agent-port.js";
import type { SteerInbox } from "../../agent/turn/steering.js";
import type { Identity } from "../../identity.js";

export interface TurnRequestInput {
  readonly prompt: string;
  readonly thinking?: ReasoningPreference | undefined;
  readonly mode: Mode;
  readonly identity?: Identity | undefined;
  readonly provider: ProviderId;
  readonly model: string;
  readonly history: readonly ChatMessage[];
  readonly materializeImages: boolean;
  readonly signal?: AbortSignal | undefined;
  readonly displayPrompt?: string | null | undefined;
  readonly steering?: SteerInbox | undefined;
  readonly previousTurn?: PreviousTurnSignal | undefined;
  readonly previousSuccessfulRequest?: SuccessfulRequestSnapshot | undefined;
  readonly providerReportedContextTokens?: number | undefined;
  readonly contextLimitTokens?: number | undefined;
  readonly getContextLimitTokens?: (
    provider: ProviderId | undefined,
    model: string | undefined,
  ) => number | undefined;
}

export interface BuiltTurnRequest {
  readonly request: RunTurnRequest;
  readonly fallbackReason?: string | undefined;
  readonly imageIssues: readonly string[];
}

export async function buildTurnRequest(input: TurnRequestInput): Promise<BuiltTurnRequest> {
  const resolved = await resolveTurnInput({
    prompt: input.prompt,
    mode: input.mode,
    provider: input.provider,
    model: input.model,
    signal: input.signal,
  });
  const budget = imageBudgetFor(resolved.provider, resolved.model);
  const retention = imageRetentionLimits(budget);
  const currentImageBytes = resolved.images.reduce((total, image) =>
    total + imagePayloadBytes(image), 0);
  const historyBudget = {
    ...budget,
    maxCount: Math.max(0, retention.maxCount - resolved.images.length),
    maxTotalBytes: Math.max(0, retention.maxTotalBytes - currentImageBytes),
  };
  const request: RunTurnRequest = {
    prompt: resolved.prompt,
    thinking: input.thinking,
    mode: resolved.mode,
    ...(input.identity ? { identity: input.identity } : {}),
    provider: resolved.provider,
    model: resolved.model,
    history: input.materializeImages
      ? await materializeHistoryImages(
          input.history,
          historyBudget,
          input.signal,
        )
      : input.history,
    attachments: resolved.attachments,
    images: resolved.images,
    visionProven: resolved.capability.support === "yes",
    ...(input.displayPrompt !== undefined
      ? { displayPrompt: input.displayPrompt }
      : {}),
    ...(input.steering ? { steering: input.steering } : {}),
    ...(input.previousTurn ? { previousTurn: input.previousTurn } : {}),
    ...(input.previousSuccessfulRequest
      ? { previousSuccessfulRequest: input.previousSuccessfulRequest }
      : {}),
    ...(input.providerReportedContextTokens !== undefined
      ? { providerReportedContextTokens: input.providerReportedContextTokens }
      : {}),
    ...(input.contextLimitTokens
      ? { contextLimitTokens: input.contextLimitTokens }
      : {}),
    ...(input.getContextLimitTokens
      ? { getContextLimitTokens: input.getContextLimitTokens }
      : {}),
  };
  return {
    request,
    ...(resolved.fallbackReason ? { fallbackReason: resolved.fallbackReason } : {}),
    imageIssues: resolved.imageIssues,
  };
}

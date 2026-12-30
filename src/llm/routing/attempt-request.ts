import { applyImageViewAvailability } from "../../prompts/index.js";
import type {
  ChatMessage,
  CompletionRequest,
  CompletionResult,
  GenerationAttemptReason,
  ProviderId,
  ReasoningArtifactProvenance,
  ReasoningEffort,
  SuccessfulRequestSnapshot,
} from "../../types.js";
import {
  effectiveThinkingEffort,
  markModelUnavailable,
  modelAcceptsImages,
  modelCatalogFacts,
  modelSupportsVision,
  visionSubstitutionOrigin,
} from "../capabilities.js";
import { isGrokProvider } from "../grok-family.js";
import { usesLiveCatalog } from "../custom-profile-resolver.js";
import { buildReasoningPayload, reasoningRejectionAdvice, stripImagesFromMessages } from "../http.js";
import type { ReasoningStyle } from "../http.js";
import { isBuiltInProviderId } from "../provider-profile.js";
import { resolveBuiltInProfile } from "../provider-profiles.js";
import { isOperationPolicyError } from "../operation-ledger.js";
import { runGenerationAttempt, withUnrecordedTransport } from "../operation-usage.js";
import {
  needsEffortPreflight,
  omissionKeepsReasoning,
  runEffortPreflight,
  PREFLIGHT_MAX_TOKENS,
  PREFLIGHT_MESSAGES,
  type EffortPreflightRoute,
  type EffortProbeOutcome,
} from "../wire/effort-preflight.js";
import { withSendableImages } from "../wire/image-payloads.js";
import { isModelNotFoundError, shouldContinueEffortLadder, shouldContinueEffortPreflight, shouldEnterEffortLadder } from "./error-classification.js";
import { forgetMainEffort, hasMainEffortKnowledge, mainEffortVerdict, resolvedMainEffort, withMainEffortProbe } from "../main-effort-discovery.js";
import type { LlmProvider, ProviderAuth } from "../provider.js";
import { legacyReasoningBlockFromArtifacts } from "../reasoning-artifacts.js";
import { clonePlain } from "../plain-clone.js";
import { sessionAffinityIdentity } from "../session-affinity.js";

export function successfulRequestSnapshot(
  provider: ProviderId,
  model: string,
  request: CompletionRequest,
): SuccessfulRequestSnapshot {
  const affinity = sessionAffinityIdentity();
  return clonePlain({
    provider,
    model,
    messages: request.messages,
    ...(affinity ? { lineage: { version: 1 as const, affinity } } : {}),
    ...(request.temperature !== undefined
      ? { temperature: request.temperature }
      : {}),
    ...(request.thinking ? { thinking: request.thinking } : {}),
    ...(request.forceReasoningReplay !== undefined
      ? { forceReasoningReplay: request.forceReasoningReplay }
      : {}),
    ...(request.tools ? { tools: request.tools } : {}),
    ...(request.toolChoice !== undefined
      ? { toolChoice: request.toolChoice }
      : {}),
    ...(request.parallelToolCalls !== undefined
      ? { parallelToolCalls: request.parallelToolCalls }
      : {}),
  });
}

export function preservedFailure(
  recoveryError: unknown,
  originalError: unknown,
): unknown {
  return isOperationPolicyError(recoveryError) ? originalError : recoveryError;
}

export function withoutReasoning(
  request: CompletionRequest,
): CompletionRequest {
  return { ...request, thinking: undefined };
}

export function withoutReasoningReplay(
  request: CompletionRequest,
): CompletionRequest {
  return {
    ...request,
    forceReasoningReplay: false,
    messages: request.messages.map((message) => {
      const hasToolSignatures = message.toolCalls?.some(
        (call) => call.thoughtSignature !== undefined,
      );
      if (
        !message.reasoningArtifacts?.length &&
        !message.reasoningBlock &&
        !message.responsesReplay &&
        !hasToolSignatures
      ) {
        return message;
      }
      const {
        reasoningArtifacts: _reasoningArtifacts,
        reasoningBlock: _reasoningBlock,
        ...rest
      } = message;
      const toolCalls = message.toolCalls?.map((call) => {
        const { thoughtSignature: _thoughtSignature, ...unsignedCall } = call;
        return unsignedCall;
      });
      return {
        ...rest,
        ...(message.responsesReplay ? {
          responsesReplay: { ...message.responsesReplay, items: message.responsesReplay.items.filter((item) => item.type !== "reasoning") },
        } : {}),
        ...(toolCalls ? { toolCalls } : {}),
      };
    }),
  };
}

function reasoningReplaySourceKey(source: ReasoningArtifactProvenance): string {
  return JSON.stringify([source.provider, source.model, source.endpointHash, source.dialect, source.legacy]);
}

export function trackReasoningReplay(request: CompletionRequest): {
  request: CompletionRequest;
  replayedSources: ReadonlySet<string>;
} {
  const replayedSources = new Set<string>();
  return {
    request: {
      ...request,
      onReasoningArtifactReplayDecision: (decision) => {
        if (decision.action === "replayed") replayedSources.add(reasoningReplaySourceKey(decision.source));
        request.onReasoningArtifactReplayDecision?.(decision);
      },
    },
    replayedSources,
  };
}

export function retireRejectedReasoningReplay(
  messages: ChatMessage[],
  provider: ProviderId,
  model: string,
  replayedSources?: ReadonlySet<string>,
): void {
  const replayModel = provider === "codex" ? modelCatalogFacts(provider, model)?.canonicalModel ?? model : model;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (!message.reasoningArtifacts?.length && !message.reasoningBlock && !message.responsesReplay &&
        !message.toolCalls?.some((call) => call.thoughtSignature)) continue;
    const replay = message.responsesReplay;
    const matchingReplay = replay?.provider === provider && replay.model === replayModel;
    const artifacts = message.reasoningArtifacts;
    const retained = artifacts?.filter((artifact) =>
      !(artifact.provenance.provider === provider &&
        (replayedSources
          ? replayedSources.has(reasoningReplaySourceKey(artifact.provenance))
          : !artifact.provenance.model || artifact.provenance.model === replayModel)),
    );
    const changedArtifacts = retained?.length !== artifacts?.length;
    const legacy = !artifacts?.length && (!replay || matchingReplay);
    if (!matchingReplay && !changedArtifacts && !legacy) continue;
    const unsigned = withoutReasoningReplay({ messages: [message] }).messages[0]!;
    messages[index] = {
      ...unsigned,
      ...(retained?.length ? { reasoningArtifacts: retained, reasoningBlock: legacyReasoningBlockFromArtifacts(retained) } : {}),
      ...(!matchingReplay && replay ? { responsesReplay: replay } : {}),
      ...(!legacy && message.toolCalls ? { toolCalls: message.toolCalls.map((call, callIndex) => {
        const rejected = artifacts?.some((artifact) => !retained?.includes(artifact) && artifact.kind === "thought-signature" &&
          (artifact.position.toolCallId === call.id || artifact.position.toolCallIndex === callIndex));
        if (!rejected) return call;
        const { thoughtSignature: _signature, ...rest } = call;
        return rest;
      }) } : {}),
    };
  }
}

export function reasoningWireKey(
  thinking: CompletionRequest["thinking"],
  style: ReasoningStyle,
  model: string,
  providerId: ProviderId,
): string {
  const profile = isBuiltInProviderId(providerId)
    ? resolveBuiltInProfile({ provider: providerId, model })
    : undefined;
  const control =
    profile && profile.reasoning.control.status === "supported"
      ? { profile, willReplayReasoning: false }
      : undefined;
  return JSON.stringify(
    buildReasoningPayload(thinking, style, model, providerId, control),
  );
}

const SELF_RECORDED_PROVIDERS = new Set<ProviderId>([
  "agentrouter",
  "bynara",
  "meta",
]);

export async function runRecordedProviderAttempt(input: {
  providerId: ProviderId;
  model: string;
  mode: "complete" | "stream";
  reason: GenerationAttemptReason;
  request: CompletionRequest;
  run: () => Promise<CompletionResult>;
}): Promise<CompletionResult> {
  if (SELF_RECORDED_PROVIDERS.has(input.providerId)) return input.run();
  return runGenerationAttempt(
    input.request,
    {
      provider: input.providerId,
      model: input.model,
      mode: input.mode,
      reason: input.reason,
    },
    input.run,
  );
}

export interface EffortPreflightInput {
  provider: LlmProvider;
  providerId: ProviderId;
  model: string;
  request: CompletionRequest;
  auth: ProviderAuth;
  singleDispatch: boolean;
  onStatus: ((message: string) => void) | undefined;
  rejectedEffort?: ReasoningEffort | undefined;
}

function probeRequestFor(
  request: CompletionRequest,
  effort: ReasoningEffort,
): CompletionRequest {
  return {
    ...request,
    messages: [...PREFLIGHT_MESSAGES],
    maxTokens: PREFLIGHT_MAX_TOKENS,
    tools: undefined,
    toolChoice: undefined,
    parallelToolCalls: undefined,
    attemptUsage: undefined,
    onToolCallDelta: undefined,
    onStreamEvent: undefined,
    onReasoningArtifactReplayDecision: undefined,
    thinking: { enabled: effort !== "none", effort },
  };
}

async function probeEffort(
  input: EffortPreflightInput,
  effort: ReasoningEffort,
): Promise<EffortProbeOutcome> {
  const { providerId, model } = input;
  const probe = probeRequestFor(input.request, effort);
  const main = input.request.purpose === "turn";
  const exact = main || usesLiveCatalog(providerId) || hasMainEffortKnowledge(providerId, model);
  const run = () => withUnrecordedTransport(
    () => input.provider.complete(probe, input.auth, input.onStatus),
    PREFLIGHT_MAX_TOKENS,
  );
  try {
    if (exact) await withMainEffortProbe({ provider: providerId, model, effort }, run);
    else await run();
    return "accepted";
  } catch (error) {
    const rejected = exact ? shouldContinueEffortPreflight(error) : shouldContinueEffortLadder(error);
    if (!rejected) {
      if (main) throw error;
      return "abort";
    }
    const acceptedEfforts = main ? reasoningRejectionAdvice(error)?.acceptedEfforts : undefined;
    return acceptedEfforts?.length ? { acceptedEfforts } : "unsupported";
  }
}

function canProbeEffort(input: EffortPreflightInput): boolean {
  return !input.singleDispatch &&
    input.providerId !== "codex" &&
    input.providerId !== "kiro" &&
    input.providerId !== "subq" &&
    !isGrokProvider(input.providerId);
}

function probedEffort(
  providerId: ProviderId,
  thinking: CompletionRequest["thinking"],
): ReasoningEffort | undefined {
  if (!thinking) return undefined;
  if (thinking.enabled) return thinking.effort;
  return thinking.effort === "none" || omissionKeepsReasoning(providerId) ? "none" : undefined;
}

function reportPreflightEffort(input: EffortPreflightInput, requested: ReasoningEffort): void {
  const { providerId, model, onStatus } = input;
  const effective = resolvedMainEffort(providerId, model, requested);
  if (effective) {
    onStatus?.(`i ${providerId}/${model} reasoning effort → ${effective === "none" ? "off" : effective}`);
    return;
  }
  if (requested === "none" && mainEffortVerdict(providerId, model, "none") === false) {
    onStatus?.(`i ${providerId}/${model} cannot turn reasoning off · using the provider default`);
  }
}

export async function preflightEffort(
  input: EffortPreflightInput,
): Promise<void> {
  if (!canProbeEffort(input)) return;
  const requested = probedEffort(input.providerId, input.request.thinking);
  if (!requested) return;
  const route: EffortPreflightRoute = {
    providerId: input.providerId,
    model: input.model,
    endpoint: input.auth.baseUrl,
    requested,
    purpose: input.request.purpose,
    rejectedEffort: input.rejectedEffort,
  };
  if (!needsEffortPreflight(route)) return;
  if (input.rejectedEffort) forgetMainEffort(input.providerId, input.model, input.rejectedEffort);
  input.onStatus?.(
    `i ${input.providerId}/${input.model} checking which reasoning efforts it accepts`,
  );
  await runEffortPreflight(route, (effort) => probeEffort(input, effort));
  if (route.purpose === "turn") reportPreflightEffort(input, requested);
}

export async function recoverRejectedMainEffort(
  input: EffortPreflightInput,
  error: unknown,
): Promise<CompletionRequest | undefined> {
  const { providerId, model, request, singleDispatch } = input;
  if (request.purpose !== "turn" || !canProbeEffort(input)) return undefined;
  if (!request.thinking || reasoningRejectionAdvice(error)?.acceptedEfforts.length) return undefined;
  if (!shouldEnterEffortLadder(error, request.thinking, providerId, model, singleDispatch)) return undefined;
  const requested = request.thinking.enabled ? request.thinking.effort : "none";
  const rejectedEffort = effectiveThinkingEffort(providerId, model, request.thinking) ?? requested;
  await preflightEffort({ ...input, rejectedEffort });
  const effort = resolvedMainEffort(providerId, model, requested);
  if (effort === undefined || effort === rejectedEffort) return undefined;
  return { ...request, thinking: { enabled: effort !== "none", effort } };
}

export function requestForRoute(
  request: CompletionRequest,
  provider: ProviderId,
  model: string,
): CompletionRequest {
  const sendable = withSendableImages(request);
  if (modelSupportsVision(provider, model)) return sendable;

  const tools = request.tools?.filter((tool) => tool.name !== "image.view");
  const forcedImageView =
    typeof request.toolChoice === "object" &&
    request.toolChoice.name === "image.view";
  const routeMessages = modelAcceptsImages(provider, model)
    ? sendable.messages
    : stripImagesFromMessages(sendable.messages);
  const messages = routeMessages.map((message) =>
    message.role === "system" && message.content.includes("image.view")
      ? {
          ...message,
          content: applyImageViewAvailability(message.content, false),
        }
      : message,
  );
  return {
    ...request,
    messages,
    ...(request.tools ? { tools } : {}),
    ...(forcedImageView
      ? { toolChoice: tools?.length ? ("auto" as const) : undefined }
      : {}),
    ...(!tools?.length && request.tools
      ? { parallelToolCalls: undefined }
      : {}),
  };
}

export function hasImageInput(request: CompletionRequest): boolean {
  return request.messages.some((message) => message.images?.length);
}

export function withoutImages(request: CompletionRequest): CompletionRequest {
  return { ...request, messages: stripImagesFromMessages(request.messages) };
}

export function revertVisionSubstitution(
  providerId: ProviderId,
  model: string,
  request: CompletionRequest,
  error: unknown,
): { request: CompletionRequest; original: string } | undefined {
  if (!isModelNotFoundError(error)) return undefined;
  const original = visionSubstitutionOrigin(providerId, model);
  if (!original) return undefined;
  markModelUnavailable(providerId, model);
  const keepImages = modelAcceptsImages(providerId, original);
  const restoredRequest: CompletionRequest = {
    ...request,
    model: original,
    messages: keepImages
      ? request.messages
      : stripImagesFromMessages(request.messages),
  };
  return {
    original,
    request: requestForRoute(restoredRequest, providerId, original),
  };
}

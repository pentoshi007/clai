import type { ChatMessage, CompletionResult } from "../../../types.js";
import { operationUsageFromError } from "../../../llm/operation-ledger.js";
import { streamWithProvider } from "../../../llm/router.js";
import { completionGenerationMetrics, interruptedGenerationMetrics } from "../../../llm/generation-metrics.js";
import { acknowledgeGenerationSubmission, withGenerationSubmission } from "../../../llm/generation-submission.js";
import { streamAlreadyEmitted } from "../../../llm/stream-progress.js";
import { auditLog } from "../../../store/logs.js";
import { jobManager } from "../../../tools/jobs.js";
import { sanitizeDisplayText as sanitizeAssistantText } from "../../../ui-core/rendering/sanitize-display.js";
import { rememberThinking } from "../../../ui/thinking.js";
import { RequestOverLimitError } from "../../request-accounting.js";
import { classifyStreamFailure, resetStreamRecoveryState } from "../../stream-recovery.js";
import { refreshTurnEndReminder } from "../turn-completion.js";
import { assembleRequest } from "./request-assembly.js";
import { withoutRepeatedHandoff } from "./declared-turn-end.js";
import { recoverFromStreamFailure, type StreamFailurePorts, type StreamFailureState } from "./stream-failure.js";
import { buildStreamRequest } from "./stream-request.js";
import { withSteerRequest } from "./steer-staging.js";
import type { StreamSession } from "./stream-session.js";
import type { TurnLoopDeps } from "./deps.js";

type CompletedRound = {
  readonly kind: "completed";
  readonly completion: CompletionResult;
  readonly toolsAttached: boolean;
};
export type RoundRequestResult = { readonly kind: "continue" } | CompletedRound;

export interface RoundRequestInput {
  readonly streamSession: StreamSession;
  readonly responderDelivery: { readonly id: string } | undefined;
  readonly delay: (ms: number) => Promise<void>;
  readonly setToolsAttached: (attached: boolean) => void;
}

export async function recoverDispatchOverLimit(
  deps: Pick<TurnLoopDeps, "messages" | "estimateNextRequestTokens" | "maybeAutoCompact">,
  error: RequestOverLimitError,
): Promise<void> {
  const beforeRecovery = deps.estimateNextRequestTokens(deps.messages);
  await deps.maybeAutoCompact("dispatch-over-limit", { bypassThreshold: true });
  if (deps.estimateNextRequestTokens(deps.messages) >= beforeRecovery) throw error;
}

function refreshSystemPrompt(deps: TurnLoopDeps): void {
  const resolved = deps.resolveNativeTools(deps.loop.provider, deps.loop.model);
  deps.setDialect(resolved.dialect, resolved.native);
  const first = deps.messages[0];
  if (first?.role !== "system") return;
  const content = deps.composeCurrentSystemPrompt(deps.nativeToolsActive());
  if (first.content !== content) deps.messages[0] = { role: "system", content };
}

function startResponderDelivery(deps: TurnLoopDeps, delivery: RoundRequestInput["responderDelivery"]): void {
  if (!delivery || jobManager.markDeliveryStarted(delivery.id, deps.session.sessionId)) return;
  jobManager.releaseResponderNotificationClaim(delivery.id);
  throw new Error(`failed to record responder delivery attempt ${delivery.id}`);
}

async function dispatchRound(deps: TurnLoopDeps, input: RoundRequestInput, messages: ChatMessage[], onSubmitted: () => void): Promise<CompletedRound> {
  const { provider, model } = deps.loop;
  const { streamSession } = input;
  const assembled = await assembleRequest({
    messages, provider, model, dialect: deps.dialect(), nativeToolsActive: deps.nativeToolsActive(),
    thinking: deps.thinking, step: deps.loop.step, contextLimitTokens: deps.currentContextLimitTokens(),
    measureRequestTokens: deps.measureRequestTokens, estimateRequestTokens: deps.estimateNextRequestTokens,
    selectTools: () => deps.selectToolDefs(deps.nativeToolsActive(), deps.useCompactSystemPrompt),
    notify: deps.writeNotice, audit: (event, payload) => auditLog(event, payload),
  }, deps.loop);
  const { toolsAttached, tools, stepMaxTokens } = assembled;
  input.setToolsAttached(toolsAttached);
  deps.loop.stepMaxTokens = stepMaxTokens;
  deps.loop.dispatchedRawRequestTokens = assembled.rawRequestTokens;
  deps.loop.dispatchedRequestRoute = { provider, model };
  startResponderDelivery(deps, input.responderDelivery);
  const request = buildStreamRequest({
    provider, model, messages, toolsAttached, tools, maxTokens: stepMaxTokens,
    allowModelFallback: deps.loop.allowModelFallback, preferModelFallback: deps.loop.preferModelFallback,
    signal: deps.options.signal, thinking: deps.thinking, onToolCallDelta: streamSession.onToolCallDelta,
    onGenerationProgress: (metrics) => deps.emit({ type: "generation-progress", metrics }),
  });
  const completion = await withGenerationSubmission(onSubmitted, async () => {
    const result = await streamWithProvider(request, streamSession.onToken, {
      onStatus: streamSession.onStatus, onStreamEvent: streamSession.onStreamEvent,
      onSuccessfulRequest: streamSession.onSuccessfulRequest, retryRateLimits: false,
    });
    acknowledgeGenerationSubmission();
    return withoutRepeatedHandoff(result, deps.counters.completion, deps.counters.productiveSteps);
  });
  return { kind: "completed", completion, toolsAttached };
}

function failurePorts(deps: TurnLoopDeps, input: RoundRequestInput): StreamFailurePorts {
  return {
    messages: deps.messages, recoveryState: deps.recoveryState, provider: deps.loop.provider,
    turnEnd: true, notify: deps.writeNotice,
    emitStatus: (text) => deps.emit({ type: "status", text }),
    emitTokenUsage: (usage, provider, model) => deps.emit({ type: "token-usage", usage, provider, model }),
    emitEmptyAssistantMessage: () => deps.emit({ type: "assistant-message", text: "" }),
    writeAssistantMessage: deps.writeAssistantMessage, writeThinkingBlock: deps.writeThinkingBlock,
    writeToolBlocked: deps.writeToolBlocked, rememberThinking, sanitizeAssistantText,
    finishDeltaParser: input.streamSession.finishDeltaParser, recoveryUserMessage: deps.recoveryUserMessage,
    forceCompact: (reason) => deps.maybeAutoCompact(reason, { bypassThreshold: true, retrySuppressed: true }),
    delay: input.delay,
  };
}

async function recoverRound(deps: TurnLoopDeps, input: RoundRequestInput, error: unknown): Promise<void> {
  if (deps.options.signal?.aborted) {
    const measurement = interruptedGenerationMetrics(error);
    if (measurement) deps.emit({ type: "generation-completed", ...measurement });
    throw error;
  }
  if (error instanceof RequestOverLimitError) return recoverDispatchOverLimit(deps, error);
  deps.emit({ type: "generation-completed" });
  const { streamSession } = input;
  const operation = operationUsageFromError(error);
  const lastAttempt = operation?.attempts.at(-1);
  const usage = operation?.aggregate.usage;
  const state: StreamFailureState = {
    freeTierConsecutiveFailures: deps.loop.freeTierConsecutiveFailures, freeTierAdvisoryShown: deps.loop.freeTierAdvisoryShown,
    lowYieldResumptions: deps.loop.lowYieldResumptions, interruptedVisible: deps.loop.interruptedVisible,
    interruptedReasoning: deps.loop.interruptedReasoning, allowModelFallback: deps.loop.allowModelFallback,
    preferModelFallback: deps.loop.preferModelFallback, visibleCommitted: deps.outputState.visibleCommitted,
  };
  const decision = await recoverFromStreamFailure(failurePorts(deps, input), state, {
    kind: classifyStreamFailure(error), error, alreadyEmitted: streamAlreadyEmitted(error),
    attemptUsage: lastAttempt && usage ? { usage, provider: lastAttempt.provider, model: lastAttempt.model } : undefined,
    accumulatedText: streamSession.accumulatedText(), streamedReasoningText: streamSession.streamedReasoningText(),
    deferredToolCalls: streamSession.deferredToolCalls,
  });
  const { visibleCommitted, ...loopChanges } = state;
  Object.assign(deps.loop, loopChanges);
  deps.outputState.visibleCommitted = visibleCommitted;
  if (decision === "rethrow") throw error;
}

export async function requestRound(deps: TurnLoopDeps, input: RoundRequestInput): Promise<RoundRequestResult> {
  let result: CompletedRound | undefined;
  try {
    refreshSystemPrompt(deps);
    refreshTurnEndReminder(deps.messages, deps.nativeToolsActive());
    result = await withSteerRequest(deps, (messages, onSubmitted) => dispatchRound(deps, input, messages, onSubmitted));
    deps.emit({
      type: "generation-completed",
      metrics: completionGenerationMetrics(result.completion),
      progress: result.completion.generationProgress,
    });
    deps.loop.freeTierConsecutiveFailures = 0;
    resetStreamRecoveryState(deps.recoveryState);
    deps.loop.allowModelFallback = false;
    deps.loop.preferModelFallback = false;
    deps.loop.lowYieldResumptions = 0;
    return result;
  } catch (error) {
    await recoverRound(deps, input, error);
    return { kind: "continue" };
  } finally {
    input.streamSession.stopHeartbeat();
    input.streamSession.finishToolCalls(result?.completion.toolCalls);
  }
}

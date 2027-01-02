
import type {
  ChatMessage,
  CompletionResult,
  ProviderId,
  SuccessfulRequestSnapshot,
} from "../../types.js";
import {
  buildDirectCompactionPrompt,
  calibratedCompactionSinglePassInputBudget,
  COMPACTION_MAX_COMPLETION_TOKENS,
  COMPACTION_MAP_MAX_COMPLETION_TOKENS,
  compactionSystemPrompt,
} from "../../agent/compaction-summary.js";
import type { Identity } from "../../identity.js";
import { loadSupermanSkillContextBlock, stripHiddenSupermanSection } from "../../skills/superman-auto.js";
import type { SkillScanInput } from "../../skills/registry.js";
import {
  capturedStableSystem,
  executeCompactionSummary,
  isCompactionOverLimitError,
  missingStableSystem,
  planCompactionReplay,
} from "../../agent/compaction-executor.js";
import {
  compactMessagesWithSummary,
  estimateMessagesTokens,
  isCompactionMemoryMessage,
  type CompactResult,
} from "../../agent/context-manager.js";
import { projectToolHistory } from "../../agent/tool-history.js";
import { compactionFailureMessage } from "../../agent/turn/compaction-messages.js";
import { acceptPlanImplementCompaction, extractCompactionSummaryBody } from "../../agent/plan-implement-compact.js";
import { stepBudget } from "../../agent/turn/loop/request-assembly.js";
import { buildContextBreakdown } from "../../agent/context-breakdown.js";
import { accountAssembledRequest, estimateMessageTokens } from "../../agent/request-accounting.js";
import { calibratedRequestTokens } from "../../llm/token-estimate-calibration.js";
import { effectiveContextWindowTokens } from "../../llm/context-windows.js";
import { contextAttemptFromOperationUsage } from "../../llm/context-snapshot.js";
import { claimDiscardedAttemptUsage } from "../../llm/operation-usage.js";
import {
  isOperationPolicyError,
  OperationLedger,
  singleAdmissionOperationPolicy,
} from "../../llm/operation-ledger.js";
import {
  AGENT_INSTRUCTIONS_PREFIX,
  SUBAGENT_INDEX_PREFIX,
  isClearedKeyedBlock,
  upsertKeyed,
} from "../../agent/injected-blocks.js";
import type {
  AnyAppEvent,
  AppEventPayloads,
} from "../events/app-event.js";
import type { EventSequencer } from "../events/sequencer.js";
import type { AgentRequestPrefix } from "../ports/agent-port.js";

export async function summarizeForSessionCompact(
  prompt: string,
  opts: {
    provider: ProviderId | undefined;
    model: string | undefined;
    signal?: AbortSignal | undefined;
    purpose?: "default" | "plan-implement" | undefined;
    stage?: "single" | "map" | "reduce" | undefined;
    sourceMessages?: readonly ChatMessage[] | undefined;
    baseRequest?: SuccessfulRequestSnapshot | undefined;
    requestSettings?: Omit<SuccessfulRequestSnapshot, "messages"> | undefined;
    history?: readonly ChatMessage[] | undefined;
    contextLimitTokens?: number | undefined;
    measureRequestTokens?: ((estimatedTokens: number) => number | undefined) | undefined;
    operation?: OperationLedger | undefined;
    identity?: Identity | undefined;
    onToken?: ((token: string, replace?: boolean) => void) | undefined;
    onUsage?: ((completion: CompletionResult) => void) | undefined;
  },
): Promise<string> {
  const { stage, purpose: _purpose, ...request } = opts;
  return executeCompactionSummary({
    ...request,
    systemContent: compactionSystemPrompt(opts.identity),
    prompt,
    maxTokens: stage === "map" ? COMPACTION_MAP_MAX_COMPLETION_TOKENS : COMPACTION_MAX_COMPLETION_TOKENS,
    stream: Boolean(opts.onToken),
    retryOnServerError: false,
    retryOnTruncation: false,
    retryOnRequestShapeRejection: false,
    qualityRetry: false,
  });
}

interface RunSessionCompactionOptions {
  readonly history: ChatMessage[];
  readonly sessionTranscript?: string | undefined;
  readonly keepRecent: number;
  readonly signal: AbortSignal;
  readonly purpose?: "default" | "plan-implement" | undefined;
  readonly durableEnvelope?: string | undefined;
  readonly agentInstructionsBlock?: string | undefined;
  readonly subagentIndexBlock?: string | undefined;
  readonly provider: ProviderId | undefined;
  readonly model: string | undefined;
  readonly identity?: Identity | undefined;
  readonly orchestration?: boolean | undefined;
  readonly skillScanInput?: SkillScanInput | undefined;
  readonly successfulRequest?: SuccessfulRequestSnapshot | undefined;
  readonly requestSettings?: Omit<SuccessfulRequestSnapshot, "messages"> | undefined;
  readonly requestPrefix?: AgentRequestPrefix | undefined;
  readonly continuationPrefix?: AgentRequestPrefix | undefined;
  readonly contextLimitTokens?: number | undefined;
  readonly requestTokensBefore?: number | undefined;
  readonly requestTokensBeforeMeasurement?:
    | "provider-reported"
    | "estimated"
    | undefined;
  readonly persist: boolean;
  readonly compactionId: string;
  readonly sequencer: EventSequencer;
  readonly emit: (event: AnyAppEvent) => void;
  readonly isCurrent: () => boolean;
  readonly sameSession: () => boolean;
  readonly commit: (result: CompactResult, reported: ReportedCompaction) => void;
  readonly persistNow: () => Promise<void>;
}

export interface ReportedCompaction {
  readonly beforeTokens: number;
  readonly afterTokens: number;
  readonly measurement: "provider-reported" | "estimated";
  readonly scope: "message-history" | "assembled-request";
}

export type SessionCompactResult = CompactResult & { readonly report?: ReportedCompaction };

type CompactionEventType =
  | "token-usage"
  | "compaction-started"
  | "compaction-delta"
  | "compaction-completed"
  | "compaction-failed";

function emit<T extends CompactionEventType>(
  options: RunSessionCompactionOptions,
  type: T,
  payload: AppEventPayloads[T],
): void {
  options.emit(options.sequencer.build(type, payload, undefined) as AnyAppEvent);
}

function reportUsage(options: RunSessionCompactionOptions, completion: CompletionResult): void {
  if (!options.isCurrent()) return;
  for (const discarded of claimDiscardedAttemptUsage(completion.operationUsage)) {
    emit(options, "token-usage", { ...discarded.usage, provider: discarded.provider, model: discarded.model, auxiliary: true });
  }
  if (!completion.usage) return;
  const attempt = contextAttemptFromOperationUsage(completion.operationUsage);
  emit(options, "token-usage", {
    ...completion.usage,
    provider: completion.provider,
    model: completion.model,
    ...(completion.api ? { api: completion.api } : {}),
    ...(attempt.kind === "generation" ? { attempt } : {}),
    auxiliary: true,
  });
}

function continuationRoute(options: RunSessionCompactionOptions) {
  const snapshot = options.successfulRequest;
  const provider = options.provider ?? snapshot?.provider;
  const matchingProvider = snapshot?.provider === provider ? snapshot : undefined;
  const model = options.model ?? matchingProvider?.model;
  const captured = matchingProvider?.model === model ? matchingProvider : undefined;
  return { provider, model, captured };
}

function sessionProjection(options: RunSessionCompactionOptions) {
  const { provider, model, captured } = continuationRoute(options);
  const prefix = options.continuationPrefix ?? options.requestPrefix;
  const systemPrompt = prefix?.systemPrompt ?? capturedStableSystem(captured);
  const { tools, thinking } = prefix ?? captured ?? {};
  const scope: ReportedCompaction["scope"] = provider && model && (systemPrompt !== undefined || tools?.length)
    ? "assembled-request"
    : "message-history";
  const contextLimitTokens = options.contextLimitTokens;
  const nativeToolsActive = Boolean(tools?.length);
  const measure = (messages: readonly ChatMessage[]) => {
    if (!provider || !model) return { requestTokens: calibratedRequestTokens(provider, model, estimateMessagesTokens(messages)), safeTokens: Infinity };
    const { minimumStepMaxTokens } = stepBudget({ provider, model, contextLimitTokens, nativeToolsActive, thinking }, {
      truncatedBudgetRounds: 0, continuationBudgetFloor: 0,
    }, nativeToolsActive);
    const { accounting } = accountAssembledRequest({
      provider, model, stream: true,
      messages: [...missingStableSystem(messages, systemPrompt), ...messages],
      tools, reasoning: thinking, contextLimitTokens, reservedOutputTokens: minimumStepMaxTokens,
      ...(nativeToolsActive ? { toolChoice: "auto", parallelToolCalls: true } : {}),
    });
    return { requestTokens: accounting.requestTokens, safeTokens: accounting.limit.effectiveSafeTokens ?? Infinity };
  };
  return { scope, measure };
}

function sessionRequestSettings(options: RunSessionCompactionOptions): Omit<SuccessfulRequestSnapshot, "messages"> | undefined {
  const { requestSettings, requestPrefix } = options;
  const { provider, model, captured } = continuationRoute(options);
  if (captured && (!requestPrefix || capturedStableSystem(captured) === requestPrefix.systemPrompt)) return captured;
  if (!requestPrefix || !provider || !model) return requestSettings;
  const { tools, thinking } = requestPrefix;
  return {
    provider, model, thinking,
    ...(tools?.length ? { tools, toolChoice: "auto", parallelToolCalls: true } : {}),
    ...requestSettings,
  };
}

function sessionSource(options: RunSessionCompactionOptions) {
  const history = projectToolHistory(options.history).messages;
  const { captured } = continuationRoute(options);
  const requestSettings = sessionRequestSettings(options);
  const { provider = options.provider, model = options.model, tools } = requestSettings ?? {};
  const contextLimitTokens = effectiveContextWindowTokens(provider, model, options.contextLimitTokens);
  const prefix = missingStableSystem(history, options.requestPrefix?.systemPrompt ?? capturedStableSystem(captured));
  const replayHistory = [...prefix, ...history];
  const instruction = buildDirectCompactionPrompt({
    messages: history,
    durableState: options.durableEnvelope,
    purpose: options.purpose,
    identity: options.identity,
    ...(options.orchestration ? { orchestration: true } : {}),
  });
  const replay = captured && requestSettings === captured ? planCompactionReplay({
    baseRequest: captured, history: replayHistory, prompt: instruction,
    maxTokens: COMPACTION_MAX_COMPLETION_TOKENS, contextLimitTokens, stream: true,
  }) : undefined;
  const budget = calibratedCompactionSinglePassInputBudget(contextLimitTokens, provider, model);
  const overhead = estimateMessagesTokens(prefix) + buildContextBreakdown([], tools).estimatedTotalTokens;
  return {
    history, instruction, provider, model, contextLimitTokens, requestSettings, prefix, replayHistory,
    singlePassInputBudgetTokens: Math.max(0, budget - overhead),
    replayRequest: replay && !replay.accounting.overLimit ? captured : undefined,
    continuationTokens: replay?.continuationAccounting.requestTokens,
  };
}

function previousTokenCount(options: RunSessionCompactionOptions): number | undefined {
  const tokens = options.requestTokensBefore;
  return typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0 ? Math.floor(tokens) : undefined;
}

function validateSessionCandidate(
  options: RunSessionCompactionOptions,
  result: CompactResult,
  beforeTokens: number,
  after: { requestTokens: number; safeTokens: number },
): void {
  if (after.requestTokens >= beforeTokens) throw new Error("The summary did not shrink the request; the original context was retained.");
  const measured = options.requestTokensBeforeMeasurement === "provider-reported" ? previousTokenCount(options) : undefined;
  const conservativeRatio = Math.max(1, (measured ?? beforeTokens) / Math.max(1, beforeTokens));
  const fit = Math.ceil(after.requestTokens * conservativeRatio);
  if (fit > after.safeTokens) {
    throw new Error(`The compacted request would not fit (~${fit.toLocaleString()} > ~${after.safeTokens.toLocaleString()} tokens); trim large outputs or use a larger context window.`);
  }
  if (options.purpose !== "plan-implement") return;
  const verdict = acceptPlanImplementCompaction({ ...result, summaryBody: extractCompactionSummaryBody(result.messages), afterMessages: result.messages });
  if (!verdict.accept) throw new Error(verdict.reason);
}

function sessionMeasurement(options: RunSessionCompactionOptions, source: ReturnType<typeof sessionSource>) {
  const projection = sessionProjection(options);
  const measured = previousTokenCount(options);
  const estimatedBefore = projection.measure(source.history).requestTokens;
  const beforeTokens = measured ?? source.continuationTokens ?? estimatedBefore;
  const measurement = options.requestTokensBeforeMeasurement === "provider-reported" && measured !== undefined
    ? "provider-reported" : "estimated";
  const event: Pick<AppEventPayloads["compaction-started"], "compactionId" | "measurement"> = {
    compactionId: options.compactionId, ...(measurement === "provider-reported" ? { measurement } : {}),
  };
  const report = (result: CompactResult): ReportedCompaction => {
    const after = projection.measure(result.messages);
    if (result.summarized) validateSessionCandidate(options, result, estimatedBefore, after);
    return { beforeTokens, measurement, afterTokens: after.requestTokens, scope: projection.scope };
  };
  return { beforeTokens, event, report };
}

function sessionSummary(
  options: RunSessionCompactionOptions,
  source: ReturnType<typeof sessionSource>,
  operation: OperationLedger,
  replay: SuccessfulRequestSnapshot | undefined,
): Parameters<typeof compactMessagesWithSummary>[1] {
  const { provider, model, contextLimitTokens, history, requestSettings, prefix } = source;
  const onToken = (text: string, replace?: boolean) => {
    if (!options.isCurrent()) return;
    emit(options, "compaction-delta", { compactionId: options.compactionId, text, ...(replace ? { replace } : {}) });
  };
  const measured = options.requestTokensBeforeMeasurement === "provider-reported" ? previousTokenCount(options) : undefined;
  return (prompt, stage = { phase: "single" }) => {
    const instruction = replay ? source.instruction : prompt;
    const messages = stage.sourceMessages ?? [];
    const fullHistory = replay || messages.length === history.length;
    return summarizeForSessionCompact(instruction, {
      provider, model, requestSettings, contextLimitTokens, operation,
      signal: options.signal,
      purpose: options.purpose,
      stage: stage.phase,
      ...(replay ? { baseRequest: replay, history: source.replayHistory } : { sourceMessages: [...prefix, ...messages] }),
      measureRequestTokens: measured && fullHistory
        ? () => measured + estimateMessageTokens({ role: "user", content: instruction }) : undefined,
      onUsage: completion => reportUsage(options, completion),
      onToken: options.persist && stage.phase !== "map" ? onToken : undefined,
    });
  };
}

function isExplicitlyCleared(messages: readonly ChatMessage[], prefix: string): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "system" && message.content.startsWith(prefix)) {
      return isClearedKeyedBlock(message.content);
    }
  }
  return false;
}

function attachManualCompactionBlocks(
  result: CompactResult,
  sourceHistory: readonly ChatMessage[],
  options: RunSessionCompactionOptions,
): CompactResult {
  if (!result.summarized) return result;
  const blocks = new Map<string, string | undefined>();
  if ("agentInstructionsBlock" in options) blocks.set(AGENT_INSTRUCTIONS_PREFIX, options.agentInstructionsBlock);
  if ("subagentIndexBlock" in options) blocks.set(SUBAGENT_INDEX_PREFIX, options.subagentIndexBlock);
  if (!blocks.size) return result;
  const prefixes = [...blocks.keys()];
  const messages = result.messages.filter(message =>
    message.role !== "system" || !prefixes.some(prefix => message.content.startsWith(prefix)),
  );
  for (const [prefix, block] of blocks) {
    if (block && !isExplicitlyCleared(sourceHistory, prefix)) upsertKeyed(messages, prefix, block);
  }
  return { ...result, messages, after: messages.length, afterTokens: estimateMessagesTokens(messages) };
}

async function compactSessionSource(options: RunSessionCompactionOptions, source: ReturnType<typeof sessionSource>) {
  const operation = new OperationLedger(singleAdmissionOperationPolicy("compaction", 2));
  const supermanSkillBlock = options.identity === "hacker"
    ? await loadSupermanSkillContextBlock(options.skillScanInput)
    : undefined;
  const execute = async (forcePrefixSlice: boolean) => {
    const replay = forcePrefixSlice ? undefined : source.replayRequest;
    const compacted = await compactMessagesWithSummary(source.history, sessionSummary(options, source, operation, replay), {
      budgetTokens: 0,
      keepRecent: options.keepRecent,
      purpose: options.purpose,
      durableEnvelope: options.durableEnvelope,
      singleAdmission: true,
      forceDirectSinglePass: Boolean(replay),
      forcePrefixSlice,
      singlePassInputBudgetTokens: source.singlePassInputBudgetTokens,
      identity: options.identity,
      ...(options.orchestration ? { orchestration: true } : {}),
      ...(supermanSkillBlock ? { supermanSkillBlock } : {}),
    });
    return attachManualCompactionBlocks(compacted, source.history, options);
  };
  try {
    return await execute(false);
  } catch (error) {
    if (!isCompactionOverLimitError(error)) throw error;
    return execute(true);
  }
}

function emitCompactionResult(
  options: RunSessionCompactionOptions,
  event: ReturnType<typeof sessionMeasurement>["event"],
  result: CompactResult,
  reported: ReportedCompaction,
): void {
  const { beforeTokens, afterTokens, scope } = reported;
  if (!result.summarized) {
    emit(options, "compaction-failed", {
      ...event, message: "There was no closed history to compact.", retainedTokens: beforeTokens,
    });
    return;
  }
  const summary = stripHiddenSupermanSection([...result.messages].reverse().find(isCompactionMemoryMessage)?.content ?? "Compacted context");
  emit(options, "compaction-completed", { ...event, beforeTokens, summary, afterTokens, contextScope: scope });
}

function reportCompactionFailure(
  options: RunSessionCompactionOptions,
  event: ReturnType<typeof sessionMeasurement>["event"],
  retainedTokens: number,
  error: unknown,
): void {
  if (!options.persist || !options.sameSession()) return;
  const message = error instanceof Error ? error.message : String(error);
  emit(options, "compaction-failed", {
    ...event, message: compactionFailureMessage({ message, policyLimited: isOperationPolicyError(error) }), retainedTokens,
  });
}

export async function runSessionCompaction(options: RunSessionCompactionOptions): Promise<SessionCompactResult> {
  const source = sessionSource(options);
  const { event, beforeTokens, report } = sessionMeasurement(options, source);
  if (options.persist) emit(options, "compaction-started", { ...event, beforeTokens });
  let result: CompactResult;
  let reported: ReportedCompaction;
  try {
    result = await compactSessionSource(options, source);
    options.signal.throwIfAborted();
    if (!options.isCurrent()) throw new Error("Session context changed during compaction; the summary was not applied.");
    reported = report(result);
    if (result.summarized) options.commit(result, reported);
    if (options.persist) emitCompactionResult(options, event, result, reported);
  } catch (error) {
    reportCompactionFailure(options, event, beforeTokens, error);
    throw error;
  }
  if (options.persist && result.summarized) await options.persistNow();
  return { ...result, report: reported };
}

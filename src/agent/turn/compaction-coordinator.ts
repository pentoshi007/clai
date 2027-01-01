import type {
  ChatMessage,
  ProviderId,
  ReasoningPreference,
  SuccessfulRequestSnapshot,
  ToolDefinition,
} from "../../types.js";
import type { SessionPlan } from "../../store/plan.js";
import type { resolveToolDialect } from "../../llm/capabilities.js";
import {
  OperationLedger,
  singleAdmissionOperationPolicy,
} from "../../llm/operation-ledger.js";
import {
  isCompactionMemoryMessage,
  shouldApplyAutoCompact,
} from "../context-manager.js";
import { isOperationPolicyError } from "../../llm/operation-ledger.js";
import { COMPACTION_MAX_ATTEMPTS } from "../compaction-attempt.js";
import { isCompactionOverLimitError } from "../compaction-executor.js";
import { describeDominantContextBlock } from "../context-breakdown.js";
import {
  planCompactionAdmission,
  type CompactionAdmissionOptions,
  type CompactionMeasurement,
} from "./compaction-admission.js";
import { executeAutomaticCompaction } from "./automatic-compaction-execution.js";
import { prepareCompactionCandidateMessages } from "./compaction-candidate.js";
import { measureCompactionFinalFit } from "./compaction-final-fit.js";
import {
  compactionFailureMessage,
  compactionSummaryText,
} from "./compaction-messages.js";
import { selectCompactionReplaySnapshot } from "./compaction-replay-selection.js";
import { repairToolProtocol } from "../tool-history.js";
import type { CompactionExecutionState } from "./compaction-summarizer.js";
import type { Identity } from "../../identity.js";
import type { SkillScanInput } from "../../skills/registry.js";
import { attachSupermanSkillToMemory, loadSupermanSkillContextBlock } from "../../skills/superman-auto.js";

export type CompactionAuditPayload = Readonly<
  Record<string, string | number | boolean | undefined>
>;

export interface CompactionAttemptLedger {
  readonly isSuppressed: (key: string) => boolean;
  readonly recordFailure: (key: string, deterministic?: boolean) => void;
  readonly recordSuccess: (key: string) => void;
  readonly isExhausted?: ((key: string) => boolean) | undefined;
}

export interface CompactionCoordinatorPorts {
  readonly messages: ChatMessage[];
  readonly identity?: Identity | undefined;
  readonly orchestration?: (() => boolean) | undefined;
  readonly skillScanInput?: SkillScanInput | undefined;
  readonly provider: () => ProviderId;
  readonly model: () => string;
  readonly dialect: () => ReturnType<typeof resolveToolDialect>;
  readonly keepRecent: number;
  readonly contextLimitTokens: () => number | undefined;
  readonly estimateRequestTokens: (messages: readonly ChatMessage[]) => number;
  readonly selectTools: () => ToolDefinition[] | undefined;
  readonly buildDurableEnvelope: () => Promise<string | undefined>;
  readonly attempts: CompactionAttemptLedger;
  readonly executionState: CompactionExecutionState;
  readonly newCompactionId: () => string;
  readonly lastSuccessfulRequestSnapshot: () =>
    SuccessfulRequestSnapshot | undefined;
  readonly clearSuccessfulRequestSnapshot: () => void;
  readonly clearProviderMeasurement: () => void;
  readonly summarize: Parameters<
    typeof executeAutomaticCompaction
  >[0]["summarize"];
  readonly loadPlan: () => Promise<SessionPlan | undefined>;
  readonly instructionsBlock: () => string | undefined;
  readonly subagentIndexBlock?: (() => string | undefined) | undefined;
  readonly skillsBlock: () => string | undefined;
  readonly planApproved: () => boolean;
  readonly resetReadOnlyGuard: () => void;
  readonly onCompacted?: ((afterTokens: number) => void) | undefined;
  readonly refreshSessionState: (plan: SessionPlan | undefined, target: ChatMessage[]) => void;
  readonly outputReserve?: ((toolsAttached: boolean) => number) | undefined;
  readonly thinking?: (() => ReasoningPreference | undefined) | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly setLastCompactionMsgCount: (count: number) => void;
  readonly writeStarted: (
    id: string,
    beforeTokens: number,
    measurement: CompactionMeasurement,
  ) => void;
  readonly writeFailed: (
    id: string,
    message: string,
    beforeTokens: number,
    measurement: CompactionMeasurement,
  ) => void;
  readonly writeCompleted: (
    id: string,
    summary: string,
    beforeTokens: number,
    afterTokens: number | undefined,
    measurement: CompactionMeasurement,
  ) => void;
  readonly notify: (level: "info" | "warn", message: string) => void;
  readonly audit: (event: string, payload: CompactionAuditPayload) => void;
  readonly measureRequestTokens?:
    | ((estimatedTokens: number) => number | undefined)
    | undefined;
}

const summaryBodyOf = (messages: readonly ChatMessage[]): string =>
  messages.find((message) => isCompactionMemoryMessage(message))?.content ?? "";

const isAbortLike = (error: Error): boolean =>
  error.name === "AbortError" || error.message.includes("aborted");

interface AdmittedCompaction {
  readonly beforeTokens: number;
  readonly estimatedBeforeTokens: number;
  readonly source: ChatMessage[];
  readonly measurement: CompactionMeasurement;
  readonly compactTrigger: number;
  readonly durableEnvelope: string | undefined;
  readonly attemptKey: string;
  readonly compactionId: string;
  readonly contextLimitTokens: number | undefined;
  readonly ledger: OperationLedger;
}

async function summarizeAdmitted(
  ports: CompactionCoordinatorPorts,
  reason: string,
  admitted: AdmittedCompaction,
  supermanSkillBlock: string | undefined,
) {
  const execute = (forcePrefixSlice: boolean) => executeAutomaticCompaction({
    messages: admitted.source,
    summarize: ports.summarize,
    tools: ports.selectTools(),
    provider: ports.provider(),
    model: ports.model(),
    contextLimitTokens: admitted.contextLimitTokens,
    keepRecent: ports.keepRecent,
    forceDirectSinglePass: !forcePrefixSlice && Boolean(ports.executionState.replaySnapshot),
    forcePrefixSlice,
    durableEnvelope: admitted.durableEnvelope,
    identity: ports.identity,
    ...(ports.orchestration?.() ? { orchestration: true } : {}),
    ...(supermanSkillBlock ? { supermanSkillBlock } : {}),
  });
  try {
    return await execute(false);
  } catch (error) {
    if (!isCompactionOverLimitError(error)) throw error;
    ports.executionState.replaySnapshot = undefined;
    ports.audit("agent.compact.slice-fallback", { reason, requestTokens: error.requestTokens, safeLimit: error.effectiveSafeTokens });
    return execute(true);
  }
}

function rejectCandidate(ports: CompactionCoordinatorPorts, admitted: AdmittedCompaction, message: string): void {
  ports.attempts.recordFailure(admitted.attemptKey, true);
  ports.writeFailed(admitted.compactionId, message, admitted.beforeTokens, admitted.measurement);
}

function acceptedCandidateTokens(
  ports: CompactionCoordinatorPorts,
  admitted: AdmittedCompaction,
  candidate: ChatMessage[],
  reason: string,
  force: boolean,
): number | undefined {
  const afterTokens = ports.estimateRequestTokens(candidate);
  const { accounting } = measureCompactionFinalFit({
    provider: ports.provider(), model: ports.model(), messages: candidate,
    contextLimitTokens: ports.contextLimitTokens(), selectTools: ports.selectTools,
    outputReserve: ports.outputReserve, thinking: ports.thinking?.(),
  });
  const projected = ports.measureRequestTokens?.(afterTokens);
  const inputTokens = Math.max(accounting.requestTokens, projected ?? afterTokens);
  const safeLimit = accounting.limit.effectiveSafeTokens ?? Infinity;
  const target = force ? safeLimit : Math.min(safeLimit, admitted.compactTrigger - 1);
  if (inputTokens > target) {
    const dominant = describeDominantContextBlock(candidate);
    ports.audit("agent.compact.overflow", { reason, candidateTokens: inputTokens, safeLimit, trigger: admitted.compactTrigger, dominant });
    const message = `Compacted request would not fit (~${inputTokens.toLocaleString()} > ~${target.toLocaleString()} tokens); largest block: ${dominant}. Trim large outputs or use a larger context window.`;
    rejectCandidate(ports, admitted, message);
    ports.notify("warn", message);
    return undefined;
  }
  if (afterTokens >= admitted.estimatedBeforeTokens || inputTokens >= admitted.beforeTokens) {
    rejectCandidate(ports, admitted, "The fully restored summary did not shrink the request; the original context was retained.");
    return undefined;
  }
  return afterTokens;
}

function commitCompaction(
  ports: CompactionCoordinatorPorts,
  admitted: AdmittedCompaction,
  candidate: ChatMessage[],
  afterTokens: number,
  reason: string,
  strategy: Awaited<ReturnType<typeof executeAutomaticCompaction>>["strategy"],
): void {
  const { attemptKey, compactionId, beforeTokens, measurement, ledger } = admitted;
  ports.messages.splice(0, ports.messages.length, ...candidate);
  ports.attempts.recordSuccess(attemptKey);
  ports.resetReadOnlyGuard();
  ports.onCompacted?.(afterTokens);
  ports.clearSuccessfulRequestSnapshot();
  ports.setLastCompactionMsgCount(ports.messages.length);
  ports.clearProviderMeasurement();
  ports.audit("agent.compact", {
    newLength: candidate.length, estimatedTokens: afterTokens, afterTokens, reason,
    strategy: strategy ?? "single", compactionAdmissions: ledger.snapshot().attempts.length,
  });
  ports.writeCompleted(compactionId, compactionSummaryText(summaryBodyOf(candidate)), beforeTokens, afterTokens, measurement);
  const before = measurement === "provider-reported" ? `${beforeTokens.toLocaleString("en-US")} tokens` : `~${beforeTokens.toLocaleString("en-US")}`;
  const afterLabel = strategy === "emergency_prefix_slice" ? " — oldest slice only (lower confidence); run /compact for a full summary" : "";
  ports.notify("info", `context auto-compacted to fit the window (${before} → ~${afterTokens.toLocaleString("en-US")} tokens)${afterLabel}`);
}

async function runAdmittedCompaction(
  ports: CompactionCoordinatorPorts, reason: string, force: boolean, admitted: AdmittedCompaction,
): Promise<void> {
  const supermanSkillBlock = ports.identity === "hacker"
    ? await loadSupermanSkillContextBlock(ports.skillScanInput)
    : undefined;
  const result = await summarizeAdmitted(ports, reason, admitted, supermanSkillBlock);
  ports.signal?.throwIfAborted();
  if (!shouldApplyAutoCompact({ ...result, summaryBody: summaryBodyOf(result.messages), afterMessages: result.messages })) {
    rejectCandidate(ports, admitted, "The generated summary was not accepted; the original context was retained.");
    return;
  }
  const livePlan = await ports.loadPlan();
  ports.signal?.throwIfAborted();
  const candidate = prepareCompactionCandidateMessages({
    messages: result.messages,
    agentInstructionsBlock: ports.instructionsBlock(),
    ...(ports.subagentIndexBlock ? { subagentIndexBlock: ports.subagentIndexBlock() } : {}),
    activeSkillsBlock: ports.skillsBlock(),
    livePlan,
    planApproved: ports.planApproved(),
    identity: ports.identity,
  });
  if (ports.identity === "hacker") {
    attachSupermanSkillToMemory(candidate, supermanSkillBlock);
  }
  ports.refreshSessionState(livePlan, candidate);
  repairToolProtocol(candidate);
  const afterTokens = acceptedCandidateTokens(ports, admitted, candidate, reason, force);
  if (afterTokens !== undefined) commitCompaction(ports, admitted, candidate, afterTokens, reason, result.strategy);
}

function reportCompactionError(ports: CompactionCoordinatorPorts, admitted: AdmittedCompaction, error: unknown): void {
  const { compactionId, beforeTokens, measurement, attemptKey } = admitted;
  const message = error instanceof Error ? error.message : String(error);
  ports.writeFailed(compactionId, compactionFailureMessage({ message, policyLimited: isOperationPolicyError(error) }), beforeTokens, measurement);
  if (ports.signal?.aborted || (error instanceof Error && isAbortLike(error))) throw error;
  const deterministic = isCompactionOverLimitError(error);
  ports.attempts.recordFailure(attemptKey, deterministic);
  ports.audit("agent.compact.failed", { reason: message });
  if (!ports.attempts.isExhausted?.(attemptKey)) return;
  const stopReason = deterministic ? "auto-compaction cannot fit this request" : `auto-compaction failed ${COMPACTION_MAX_ATTEMPTS} times`;
  ports.notify("warn", `${stopReason}; the original context was retained. Run /compact manually, trim large outputs, or raise the session context limit.`);
  ports.audit("agent.compact.exhausted", { reason: message });
}

async function admitCompaction(ports: CompactionCoordinatorPorts, options: CompactionAdmissionOptions) {
  return planCompactionAdmission({
    messages: ports.messages,
    provider: ports.provider(), model: ports.model(), dialect: ports.dialect(),
    contextLimitTokens: ports.contextLimitTokens(), keepRecent: ports.keepRecent,
    estimateRequestTokens: ports.estimateRequestTokens,
    selectTools: ports.selectTools,
    buildDurableEnvelope: ports.buildDurableEnvelope,
    isSuppressed: ports.attempts.isSuppressed.bind(ports.attempts),
    isExhausted: ports.attempts.isExhausted?.bind(ports.attempts),
    measureRequestTokens: ports.measureRequestTokens,
    audit: ports.audit,
  }, options);
}

export const createCompactionCoordinator = (ports: CompactionCoordinatorPorts) =>
  async (reason: string, options: CompactionAdmissionOptions = {}): Promise<void> => {
    const admission = await admitCompaction(ports, options);
    if (!admission.admitted) return;
    ports.signal?.throwIfAborted();
    const source = [...ports.messages];
    const repaired = repairToolProtocol(source) > 0;
    const admitted: AdmittedCompaction = {
      ...admission, source,
      compactionId: ports.newCompactionId(),
      contextLimitTokens: ports.contextLimitTokens(),
      ledger: new OperationLedger(singleAdmissionOperationPolicy("compaction", 3)),
    };
    const { compactionId, ledger, contextLimitTokens, durableEnvelope, beforeTokens, measurement } = admitted;
    ports.executionState.activeId = compactionId;
    ports.executionState.activeLedger = ledger;
    ports.executionState.replaySnapshot = repaired ? undefined : selectCompactionReplaySnapshot({
      snapshot: ports.lastSuccessfulRequestSnapshot(), history: source,
      provider: ports.provider(), model: ports.model(), contextLimitTokens, durableEnvelope,
      ...(ports.orchestration?.() ? { orchestration: true } : {}),
    });
    ports.writeStarted(compactionId, beforeTokens, measurement);
    try {
      await runAdmittedCompaction(ports, reason, options.bypassThreshold === true, admitted);
    } catch (error) {
      reportCompactionError(ports, admitted, error);
    } finally {
      ports.executionState.activeId = undefined;
      ports.executionState.activeLedger = undefined;
      ports.executionState.replaySnapshot = undefined;
    }
  };

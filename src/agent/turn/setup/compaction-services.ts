import { randomUUID } from "node:crypto";
import type {
  ChatMessage,
  CompletionResult,
  ProviderId,
  ReasoningPreference,
  SuccessfulRequestSnapshot,
  ToolDefinition,
} from "../../../types.js";
import type { ToolDialect } from "../../../llm/tool-protocol.js";
import type { SessionPlan } from "../../../store/plan.js";
import type {
  BackgroundJob,
  ResponderNotification,
} from "../../../tools/jobs.js";
import type { OutcomeEnvelope } from "../../outcomes.js";
import type { SubagentRun } from "../../subagents/types.js";
import type { EnvelopeOrchestrationState, WorkLedger } from "../../durable-envelope.js";
import type {
  CompactionExecutionState,
} from "../compaction-summarizer.js";
import type { CompactionAttemptLedger } from "../../compaction-attempt.js";
import { refreshCompactedSession } from "../compaction-candidate.js";
import { createCompactionSummarizer } from "../compaction-summarizer.js";
import { createCompactionRequestEstimator } from "../compaction-request-estimator.js";
import { createCompactionDurableEnvelopeBuilder } from "../compaction-durable-envelope.js";
import {
  createCompactionCoordinator,
  type CompactionAuditPayload,
} from "../compaction-coordinator.js";
import type { CompactionMeasurement } from "../compaction-admission.js";
import type { Identity } from "../../../identity.js";
import type { SkillScanInput } from "../../../skills/registry.js";

export type CompactionAuditSink = (
  event: string,
  payload: CompactionAuditPayload,
) => void;

export interface CompactionServicesInput {
  readonly messages: ChatMessage[];
  readonly identity?: Identity | undefined;
  readonly skillScanInput?: SkillScanInput | undefined;
  readonly provider: () => ProviderId;
  readonly model: () => string;
  readonly dialect: () => ToolDialect;
  readonly signal: AbortSignal | undefined;
  readonly keepRecent: number;
  readonly sessionId: string;
  readonly outcome: OutcomeEnvelope;
  readonly ledger: WorkLedger;
  readonly attempts: CompactionAttemptLedger;
  readonly executionState: CompactionExecutionState;
  readonly contextLimitTokens: () => number | undefined;
  readonly selectTools: () => ToolDefinition[] | undefined;
  readonly selectToolsForResolvedDialect: () => ToolDefinition[] | undefined;
  readonly loadPlan: () => Promise<SessionPlan | undefined>;
  readonly loadPlanStrict: () => Promise<SessionPlan | undefined>;
  readonly projectRoot: () => string | undefined;
  readonly detectPackageManager: (root: string) => string | undefined;
  readonly pendingNotifications: () => readonly ResponderNotification[];
  readonly runningJobs: () => readonly BackgroundJob[];
  readonly recentJobs: () => readonly BackgroundJob[];
  readonly subagents: () => readonly SubagentRun[];
  readonly orchestration?: (() => EnvelopeOrchestrationState | undefined) | undefined;
  readonly orchestrationActive?: (() => boolean) | undefined;
  readonly requestSnapshot: () => SuccessfulRequestSnapshot | undefined;
  readonly measureRequestTokens?:
    | ((estimatedTokens: number) => number | undefined)
    | undefined;
  readonly thinking?: (() => ReasoningPreference | undefined) | undefined;
  readonly outputReserve: (toolsAttached: boolean) => number;
  readonly clearRequestSnapshot: () => void;
  readonly clearProviderMeasurement: () => void;
  readonly instructionsBlock: () => string | undefined;
  readonly subagentIndexBlock?: (() => string | undefined) | undefined;
  readonly skillsBlock: () => string | undefined;
  readonly planApproved: () => boolean;
  readonly resetReadOnlyGuard: () => void;
  readonly onCompacted?: ((afterTokens: number) => void) | undefined;
  readonly restoreRequestContext: (target: ChatMessage[]) => void;
  readonly refreshSessionState: (plan: SessionPlan | undefined, target: ChatMessage[]) => void;
  readonly setLastCompactionMsgCount: (count: number) => void;
  readonly writeDelta: (id: string, text: string, replace?: boolean) => void;
  readonly onUsage: (completion: CompletionResult) => void;
  readonly writeStarted: (
    id: string,
    beforeTokens: number,
    measurement: CompactionMeasurement,
  ) => void;
  readonly writeFailed: (
    id: string,
    message: string,
    retainedTokens: number,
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
  readonly audit: CompactionAuditSink;
}

export interface CompactionServices {
  readonly estimateNextRequestTokens: ReturnType<
    typeof createCompactionRequestEstimator
  >;
  readonly buildDurableEnvelope: ReturnType<
    typeof createCompactionDurableEnvelopeBuilder
  >;
  readonly maybeAutoCompact: ReturnType<typeof createCompactionCoordinator>;
}

function automaticSummarizer(input: CompactionServicesInput) {
  return createCompactionSummarizer({
    provider: input.provider(),
    model: input.model(),
    identity: input.identity,
    signal: input.signal,
    history: input.messages,
    state: input.executionState,
    currentContextLimitTokens: input.contextLimitTokens,
    measureRequestTokens: input.measureRequestTokens,
    toolsForSourceMessages: input.selectTools,
    requestSettings: () => {
      const snapshot = input.requestSnapshot();
      if (snapshot?.provider === input.provider() && snapshot.model === input.model() &&
        snapshot.messages[0]?.content === input.messages[0]?.content) return snapshot;
      const tools = input.selectTools();
      return {
        provider: input.provider(),
        model: input.model(),
        thinking: input.thinking?.(),
        ...(tools?.length
          ? { tools, toolChoice: "auto" as const, parallelToolCalls: true }
          : {}),
      };
    },
    writeDelta: input.writeDelta,
    onUsage: input.onUsage,
  });
}

function automaticEnvelope(input: CompactionServicesInput) {
  return createCompactionDurableEnvelopeBuilder({
    messages: input.messages,
    outcome: input.outcome,
    ledger: input.ledger,
    loadPlan: input.loadPlanStrict,
    getProjectRoot: input.projectRoot,
    detectPackageManager: input.detectPackageManager,
    getPendingNotifications: input.pendingNotifications,
    getRunningJobs: input.runningJobs,
    getRecentJobs: input.recentJobs,
    getSubagents: input.subagents,
    getOrchestration: input.orchestration,
  });
}

export const createCompactionServices = (
  input: CompactionServicesInput,
): CompactionServices => {
  const summarize = automaticSummarizer(input);
  const buildDurableEnvelope = automaticEnvelope(input);
  const estimateNextRequestTokens = createCompactionRequestEstimator({
    provider: input.provider,
    model: input.model,
    selectTools: input.selectToolsForResolvedDialect,
    thinking: input.thinking,
  });
  const maybeAutoCompact = createCompactionCoordinator({
    messages: input.messages,
    identity: input.identity,
    orchestration: () => Boolean(input.orchestrationActive?.()),
    skillScanInput: input.skillScanInput,
    provider: input.provider,
    model: input.model,
    dialect: input.dialect,
    keepRecent: input.keepRecent,
    contextLimitTokens: input.contextLimitTokens,
    estimateRequestTokens: estimateNextRequestTokens,
    selectTools: input.selectTools,
    buildDurableEnvelope,
    attempts: {
      isSuppressed: (key) => input.attempts.isSuppressed(key),
      recordFailure: (key, deterministic) => input.attempts.recordFailure(key, deterministic),
      recordSuccess: (key) => input.attempts.recordSuccess(key),
      isExhausted: (key) => input.attempts.isExhausted(key),
    },
    executionState: input.executionState,
    newCompactionId: () => `compact-${randomUUID().slice(0, 12)}`,
    lastSuccessfulRequestSnapshot: input.requestSnapshot,
    clearSuccessfulRequestSnapshot: input.clearRequestSnapshot,
    clearProviderMeasurement: input.clearProviderMeasurement,
    measureRequestTokens: input.measureRequestTokens,
    signal: input.signal,
    thinking: input.thinking,
    outputReserve: input.outputReserve,
    summarize,
    loadPlan: input.loadPlan,
    instructionsBlock: input.instructionsBlock,
    subagentIndexBlock: input.subagentIndexBlock,
    skillsBlock: input.skillsBlock,
    planApproved: input.planApproved,
    resetReadOnlyGuard: input.resetReadOnlyGuard,
    onCompacted: input.onCompacted,
    refreshSessionState: (plan, target) => refreshCompactedSession(target, () => {
      input.restoreRequestContext(target);
      input.refreshSessionState(plan, target);
    }),
    setLastCompactionMsgCount: input.setLastCompactionMsgCount,
    writeStarted: input.writeStarted,
    writeFailed: input.writeFailed,
    writeCompleted: input.writeCompleted,
    notify: input.notify,
    audit: input.audit,
  });

  return { estimateNextRequestTokens, buildDurableEnvelope, maybeAutoCompact };
};

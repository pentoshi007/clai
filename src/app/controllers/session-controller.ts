import type {
  ChatMessage,
  CompletionResult,
  Mode,
  ProviderId,
  SuccessfulRequestSnapshot,
  TokenUsage,
  ToolResult,
} from "../../types.js";
import {
  projectToolHistory,
  repairToolProtocol,
} from "../../agent/tool-history.js";
import {
  formatContextChip,
  type ContextUsageSnapshot,
} from "../../llm/token-usage.js";
import {
  isProviderMeasuredPrecision,
  type ContextAttemptReference,
  type ContextSnapshotLimit,
  type ContextSnapshotV1,
} from "../../llm/context-snapshot.js";
import {
  compactedContextSnapshot,
  recordAuxiliaryUsageSnapshot,
  recordContextUsageSnapshot,
  resolveContextSnapshot as resolveSnapshot,
  contextSnapshotForRoute,
  restoredContextSnapshot,
  createContextProjector,
  type PartialUsageSnapshot,
  type ContextProjection,
  type ContextUsageTarget,
} from "./session-context-usage.js";
import { createSessionPolicy, isAbortError, type SessionPolicy } from "../../agent/session-policy.js";
import { resetSecurityReminderState } from "../../agent/security-reminders.js";
import { promptCacheReading } from "../../llm/prompt-cache-observation.js";
import { SubagentManager, type SubagentStopOutcome } from "../../agent/subagents/manager.js";
import { claimDiscardedAttemptUsage, knownAttemptUsage, type OperationUsageSnapshot } from "../../llm/operation-usage.js";
import { getActiveProjectRoot } from "../../agent/project-root.js";
import type { McpRuntime } from "../../mcp/runtime.js";
import {
  collectCompactionEnvelopeInput,
  collectManagerOrchestrationState,
  createCompactionDurableEnvelopeBuilder,
  type CompactionDurableEnvelopePorts,
} from "../../agent/turn/compaction-durable-envelope.js";
import { summarizeCarriedWork } from "../../agent/durable-envelope.js";
import { detectPackageManager } from "../../agent/workspace-orient.js";
import { createSubagentStore } from "../../store/subagents.js";
import { SessionSubagents } from "./session-subagents.js";
import { awaitsPauseDecision, isLiveSubagentRun } from "../../agent/subagents/attention.js";
import { isHackerOrchestrationActive } from "../../agent/subagents/hacker-types.js";
import { loadSubagentIndexBlock } from "../../agent/subagents/orchestration-store.js";
import { loadAgentInstructions } from "../../instructions/load.js";
import type { SubagentIntegrateAction, SubagentRun } from "../../agent/subagents/types.js";
import { subagentAwaitsIntegration } from "../../ui-core/rendering/subagent-source.js";
import { previousTurnSignal } from "./turn-continuation.js";
import type { PreviousTurnSignal } from "../../agent/continue-orient.js";
import { buildTurnRequest, type TurnRequestInput } from "./session-turn-request.js";
import { attachmentDisplayText } from "../../attachments/labels.js";
import { resolveTurnInput } from "../../attachments/service.js";
import { clearTextOnlyModels } from "../../llm/tool-protocol.js";
import { prefetchProviderCatalog } from "../../llm/catalog-prefetch.js";
import { usesLiveCatalog } from "../../llm/custom-profile-resolver.js";
import { publishRouteReasoningVocabulary } from "../../llm/route-vocabulary.js";
import { getConfig, getDefaultIdentity, getProviderModel, isHackerOrchestrationFeatureEnabled, setDefaultIdentity } from "../../store/config.js";
import { identityMode, resolveIdentity, type Identity } from "../../identity.js";
import { beginSessionWorkspace, getActiveSessionWorkspace, type SessionWorkspace } from "../../store/session-workspace.js";
import { safeCwd } from "../../os/cwd.js";
import { materializeHistoryImages } from "../../store/history.js";
import { imageBudgetFor } from "../../attachments/image-content.js";
import { capturedStableSystem } from "../../agent/compaction-executor.js";
import {
  runSessionCompaction,
  type ReportedCompaction,
  type SessionCompactResult,
} from "./session-compact-helper.js";
import type { CompactResult } from "../../agent/context/compact-with-summary.js";
import { settlePersistedResponderResults } from "./responder-settlement.js";
import type { TranscriptItem as ClassicTranscriptItem } from "../ports/transcript-item.js";
import { asSessionId, type AnyAppEvent, type SessionId, type TurnId, type TypedAppEvent } from "../events/app-event.js";
import { EventSequencer, type Clock, type IdFactory } from "../events/sequencer.js";
import { OutputSpool } from "../events/event-buffer.js";
import type { AgentPort, RunTurnRequest } from "../ports/agent-port.js";
import type { JobsPort } from "../ports/jobs-port.js";
import type { InteractiveSessionsPort } from "../ports/interactive-sessions-port.js";
import type { PersistencePort } from "../ports/persistence-port.js";
import { mergeCancelAllResult } from "./cancel-all-result.js";
import { withSessionAffinity } from "../../llm/session-affinity.js";
import type { ConfirmationPort } from "../ports/confirm-port.js";
import { confirmToolExecution, ensurePentestAuthorization } from "../../agent/confirm-port.js";
import { createPromptMutex } from "../../agent/turn/tool-call-preparation.js";
import { EngagementPolicyEngine } from "../../safety/engagement-policy.js";
import type { RiskDecision } from "../../safety/classifier.js";
import { filesystemPermission } from "../../safety/filesystem-permissions.js";
import type { ReasoningPreference, ToolCall } from "../../types.js";
import type { PromptOrigin } from "../ports/prompt-origin.js";
import type { SecretPort, SecretRequest } from "../ports/secret-port.js";
import { requiresWorkerConsent } from "../../agent/subagents/worker-approval.js";
import type { QuestionPort } from "../ports/question-port.js";
import { TurnController, type TurnResult, type TurnRunOptions } from "./turn-controller.js";
import { SessionLoopRecovery } from "./session-loop-recovery.js";
import { CompositeDisposable, type Disposable } from "./disposable.js";
import {
  hasPersistableHistory,
  mintSessionId,
  pathBackedMessages,
  persistedContextUsage,
  SessionPersistenceQueue,
} from "./session-persistence.js";
import { otherFollowUpMode, type FollowUpMode } from "../follow-up-mode.js";
import {
  SessionPromptQueue,
  type CompactionOutcome,
  type QueuedPromptOptions,
  type TurnDisplayOptions,
} from "./session-prompt-queue.js";
import {
  IDLE_RESPONDER_STATE,
  SessionResponder,
  type ResponderRuntimeState,
} from "./session-responder.js";
import { customContextLimit, setCustomContextLimit } from "../../store/context-limits.js";
import {
  SessionUsageLedger,
  type SessionUsageReport,
} from "./session-usage-ledger.js";
import { completeForSessionNaming, SessionNamer } from "./session-naming.js";
import { SessionPromptStore, type SessionPromptInput } from "../../store/session-prompts.js";
import { forgetPrivateFindings } from "../../store/findings.js";
import { legacySessionPrompts } from "./session-prompt-history.js";
import { SessionChanges, type FileLineChanges, type SessionChangesReport } from "./session-changes.js";
import { SessionLateWork } from "./session-late-work.js";
import { isInternalChatMessage } from "../../types.js";
import { generationTokensPerSecond, type GenerationProgress } from "../../llm/generation-metrics.js";
import { randomUUID } from "node:crypto";
import { evaluateGoal } from "../../agent/goal/goal-evaluator.js";
import { goalConditionInContext } from "../../agent/goal/goal-prompts.js";
import type { GoalVerdict } from "../../agent/goal/goal-verdict.js";
import { isWakeableResponderJob } from "../../agent/turn/responder-dependency.js";
import { effectiveContextWindowTokens } from "../../llm/context-windows.js";
import { SessionGoal, type GoalBackgroundWork, type GoalTimers } from "./session-goal.js";
import type { GoalReport, GoalSetResult, GoalView } from "./goal-types.js";
import type { PersistedGoal } from "../ports/persistence-port.js";

export interface SubagentsRuntimeState {
  readonly enabled: boolean;
  readonly running: number;
  readonly settled: number;
  readonly total: number;
  readonly pendingDelivery: number;
  readonly implementing: number;
  readonly awaitingIntegration: number;
}

export interface SessionState {
  readonly sessionId: SessionId;
  readonly mode: Mode;
  readonly identity: Identity;
  readonly provider: ProviderId | undefined;
  readonly model: string | undefined;
  readonly running: boolean;
  readonly followUpMode: FollowUpMode | undefined;
  readonly thinking: Readonly<ReasoningPreference>;
  readonly compacting: boolean;
  readonly historyLength: number;
  readonly queued: readonly string[];
  readonly responder: ResponderRuntimeState;
  readonly subagents: SubagentsRuntimeState;
  readonly title: string | undefined;
  readonly contextSnapshot: ContextSnapshotV1 | undefined;
  readonly contextUsage: ContextUsageSnapshot | undefined;
  readonly contextChip: string | undefined;
  readonly contextLimit?: ContextSnapshotLimit | undefined;
  readonly generation?: GenerationProgress | undefined;
  readonly goal?: GoalView | undefined;
}

export type NoticeLevel = "info" | "warn";

export interface SessionControllerDeps {
  readonly agent: AgentPort;
  readonly persistence: PersistencePort;
  readonly jobs?: JobsPort | undefined;
  readonly interactiveSessions?: InteractiveSessionsPort | undefined;
  readonly emit: (event: AnyAppEvent) => void;
  readonly sessionId?: string | undefined;
  readonly thinking?: ReasoningPreference | undefined;
  readonly provider?: ProviderId | undefined;
  readonly model?: string | undefined;
  readonly mode?: Mode | undefined;
  readonly identity?: Identity | undefined;
  readonly confirm?: ConfirmationPort | undefined;
  readonly requestSecret?: SecretPort["request"] | undefined;
  readonly askUser?: QuestionPort["ask"] | undefined;
  readonly idFactory?: IdFactory | undefined;
  readonly clock?: Clock | undefined;
  readonly mintTurnId?: (() => TurnId) | undefined;
  
  readonly getTranscriptSnapshot?: (() => ClassicTranscriptItem[] | undefined) | undefined;
  readonly absorbPersistedTranscript?: ((incoming: readonly ClassicTranscriptItem[]) => readonly ClassicTranscriptItem[]) | undefined;
  readonly lateWorkPollMs?: number | undefined;
  readonly noHistory?: boolean | undefined;
  readonly notifyResponderDelivery?: ((summary: string) => void) | undefined;
  readonly titleCompleter?: ((messages: ChatMessage[]) => Promise<string>) | undefined;
  readonly goalTimers?: GoalTimers | undefined;
  readonly mcp?: McpRuntime | undefined;
}

export type TurnEndListener = (result: TurnResult) => void;
export type SessionStateListener = () => void;

type SessionTurnOptions = TurnDisplayOptions & Pick<TurnRunOptions, "onStarted" | "onSubmitted"> & {
  materializeHistoryImages?: boolean | undefined;
  historyPrompts?: readonly string[];
};

type HistoryLoadOptions = {
  sessionId?: string;
  title?: string | undefined;
  thinking?: ReasoningPreference | undefined;
  contextUsage?: ContextUsageSnapshot | PartialUsageSnapshot | undefined;
  persistenceRevision?: number | undefined;
  previousTurn?: PreviousTurnSignal | undefined;
  workspaceFolder?: string | undefined;
  workspaceCode?: string | undefined;
  provider?: ProviderId | undefined;
  model?: string | undefined;
  identity?: Identity | undefined;
  transcript?: readonly ClassicTranscriptItem[] | undefined;
  changes?: readonly FileLineChanges[] | undefined;
  unsyncedItemIds?: readonly string[] | undefined;
  alreadyPersisted?: boolean | undefined;
};

function sessionThinking(
  { enabled, effort, ultra }: ReasoningPreference = { enabled: true, effort: "max" },
): Readonly<ReasoningPreference> {
  const useUltra = enabled && effort === "max" && ultra === true;
  return Object.freeze({ enabled, effort, ...(useUltra ? { ultra: true } : {}) });
}

export class SessionController implements Disposable {
  readonly spool = new OutputSpool();

  private sessionIdValue: SessionId;
  private readonly sequencer: EventSequencer;
  private readonly turn: TurnController;
  private policy: SessionPolicy;
  private subagentsValue: SubagentManager;
  private readonly subagentDelivery: SessionSubagents;
  private ultraOrchestration = false;
  private thinkingValue: Readonly<ReasoningPreference>;
  private unsettledTurns = 0;
  private readonly disposables = new CompositeDisposable();
  private readonly turnEndListeners = new Set<TurnEndListener>();
  private readonly stateListeners = new Set<SessionStateListener>();

  private historyValue: ChatMessage[] = [];
  private historyVersion = 0;
  private readonly prompts: SessionPromptQueue;
  private readonly loopRecovery: SessionLoopRecovery;
  private readonly goal: SessionGoal;
  private readonly responder: SessionResponder | undefined;
  private provider: ProviderId | undefined;
  private model: string | undefined;
  private identityValue: Identity;
  private mode: Mode;
  private followUpMode: FollowUpMode = "steer";
  private compactingFlag = false;
  private readonly activeCompactions = new Set<string>();
  private compactAbort: AbortController | undefined;
  private sessionTitle: string | undefined;
  private readonly namer: SessionNamer;
  private promptHistoryValue: SessionPromptStore;
  private promptHistoryErrorReported = false;
  private pendingPromptWrites = new Map<SessionPromptInput, Promise<void> | undefined>();
  private legacyPromptSource: (() => Iterable<SessionPromptInput>) | undefined;
  private lastMainRequestSnapshot: SuccessfulRequestSnapshot | undefined;
  private generation: GenerationProgress | undefined;
  private lastAutosaveAt = 0;
  private autosaveInFlight = false;
  private contentVersion = 0;
  private persistedVersion = 0;
  private readonly persistence: SessionPersistenceQueue;
  private static readonly AUTOSAVE_MIN_MS = 15_000;
  private contextSnapshot: ContextSnapshotV1 | undefined;
  private lastContextCompactionId: string | undefined;
  private readonly usageLedger = new SessionUsageLedger();
  private readonly changeLedger = new SessionChanges();
  private readonly lateWork: SessionLateWork;
  private lifecycleGeneration = 0;
  private lastTurnResult: TurnResult | undefined;
  private restoredPreviousTurn: PreviousTurnSignal | undefined;
  private activeTurnGeneration: number | undefined;
  private turnTokenBaseline: number | undefined;
  private closing = false;
  private readonly settledWaiters = new Set<() => void>();
  private readonly projectContext = createContextProjector((snapshot) =>
    formatContextChip(snapshot, { compact: false }),
  );

  constructor(private readonly deps: SessionControllerDeps) {
    this.sessionIdValue = asSessionId(deps.sessionId ?? mintSessionId());
    this.promptHistoryValue = new SessionPromptStore(this.sessionIdValue);
    this.persistence = new SessionPersistenceQueue(deps.persistence);
    this.lateWork = new SessionLateWork({
      persistence: this.persistence,
      sessionId: () => this.sessionIdValue,
      ready: () => this.canAbsorbLateWork(),
      absorb: deps.absorbPersistedTranscript,
      absorbed: () => {
        this.contentVersion += 1;
        this.notifyState();
        void this.persistNow().catch(() => undefined);
      },
      pollMs: deps.lateWorkPollMs,
    });
    this.provider = deps.provider;
    this.model = deps.model;
    this.identityValue = deps.identity ?? getDefaultIdentity();
    this.mode = identityMode(this.identityValue, deps.mode);
    this.thinkingValue = sessionThinking(deps.thinking);
    this.policy = createSessionPolicy(this.sessionIdValue, this.identityValue, this.deps.noHistory);
    this.subagentsValue = this.createSubagents();
    this.policy.subagents = this.subagentsValue;
    void this.deps.interactiveSessions?.activateOwner(this.sessionIdValue).catch(() => undefined);
    beginSessionWorkspace();
    this.refreshProviderCatalog();
    publishRouteReasoningVocabulary(this.provider, this.model);
    this.sequencer = new EventSequencer(
      this.sessionIdValue,
      deps.idFactory,
      deps.clock,
    );
    this.turn = this.disposables.add(
      new TurnController({
        agent: deps.agent,
        sequencer: this.sequencer,
        spool: this.spool,
        emit: (event) => this.observeEmit(event),
        mintTurnId: deps.mintTurnId,
      }),
    );
    this.prompts = this.createPromptQueue();
    this.loopRecovery = new SessionLoopRecovery({
      notice: (text) => this.notice("warn", text),
      enqueue: (prompt, label) => this.prompts.enqueuePriority(prompt, label),
    });
    this.goal = this.createGoal();
    this.subagentDelivery = this.createSubagentDelivery();
    this.subagentDelivery.bind(this.subagentsValue);
    this.namer = this.createNamer();
    this.responder = this.createResponder();
    this.prompts.rebind();
  }

  private createPromptQueue(): SessionPromptQueue {
    const { persistence } = this.deps;
    return new SessionPromptQueue({
      isRunning: () => this.turn.running,
      isCompacting: () => this.compactingFlag,
      abort: (reason) => this.abort(reason),
      notifyState: () => {
        this.notifyState();
        if (!this.prompts.hasPending()) this.goal.scheduleWake();
      },
      notice: (text) => this.notice("info", text),
      runTurn: (prompt, options) => this.runTurn(prompt, options),
      load: () => {
        if (!this.isPromptHistoryEnabled()) return [];
        try { return persistence.loadQueuedPrompts?.(this.sessionIdValue) ?? []; }
        catch (error) {
          this.notice("warn", `could not restore queued prompts: ${error instanceof Error ? error.message : String(error)}`);
          return [];
        }
      },
      save: (prompts) => {
        if (!this.isPromptHistoryEnabled()) return;
        try { persistence.saveQueuedPrompts?.(this.sessionIdValue, prompts); }
        catch (error) { this.notice("warn", `could not save queued prompts: ${error instanceof Error ? error.message : String(error)}`); }
      },
      lastTurnResult: () => this.lastTurnResult,
    });
  }

  private createGoal(): SessionGoal {
    return new SessionGoal({
      now: () => this.contextTimestamp(),
      mintId: () => randomUUID(),
      isBusy: () => this.closing || this.turn.running || this.compactingFlag || this.unsettledTurns > 0,
      hasQueuedWork: () => this.prompts.hasPending(),
      mode: () => this.mode,
      background: () => this.goalBackgroundWork(),
      tokens: () => this.usageLedger.report().totals.totalTokens,
      evaluate: (objective, signal, reserveExcerptRetry) => this.evaluateGoal(objective, signal, reserveExcerptRetry),
      conditionInContext: (objective) => goalConditionInContext(objective, this.history),
      runTurn: (prompt, options) => {
        if (options.kickoff) this.activateUserWork();
        return this.runTurn(prompt, { displayPrompt: options.displayPrompt });
      },
      load: () => this.loadGoal(),
      save: (goal) => this.saveGoal(goal),
      emit: (update) => this.deps.emit(this.sequencer.build("goal-updated", update, undefined)),
      notifyState: () => this.notifyState(),
      idle: () => {
        this.responder?.scheduleWake();
        this.subagentDelivery.scheduleWake();
      },
      timers: this.deps.goalTimers,
    });
  }

  private createSubagentDelivery(): SessionSubagents {
    return new SessionSubagents({
      sessionId: () => this.sessionIdValue,
      isBusy: () => this.turn.running || this.compactingFlag || this.unsettledTurns > 0 || this.goal.evaluating,
      hasQueuedWork: () => this.prompts.hasPending(),
      continueQueue: () => this.prompts.continue(),
      hackerOrchestration: () => isHackerOrchestrationActive({
        identity: this.identityValue,
        mode: this.mode,
        isPlanMode: this.mode === "plan",
        orchestrationEnabled: this.subagentsValue.enabled,
        featureEnabled: isHackerOrchestrationFeatureEnabled(getConfig()),
      }),
      runTurn: (prompt) => this.runTurn(prompt, {
        displayPrompt: null,
        materializeHistoryImages: false,
      }),
      notifyState: () => {
        this.notifyState();
        this.goal.scheduleWake();
      },
    });
  }

  private createNamer(): SessionNamer {
    return new SessionNamer({
      complete:
        this.deps.titleCompleter ??
        ((messages) => withSessionAffinity(`${this.sessionIdValue}:auxiliary`, () =>
          completeForSessionNaming(
            messages,
            { provider: this.provider, model: this.model },
          ))),
      applyTitle: (title) => {
        this.sessionTitle = title;
        this.contentVersion += 1;
        this.notifyState();
        void this.persistNow().catch(() => undefined);
      },
      enabled: () => this.isPromptHistoryEnabled(),
      prompts: () => this.promptHistoryValue.namingWindow(),
    });
  }

  private createResponder(): SessionResponder | undefined {
    const { jobs, persistence, notifyResponderDelivery } = this.deps;
    if (!jobs) return;
    const responder = new SessionResponder({
      jobs,
      persistence,
      sessionId: () => this.sessionIdValue,
      isBusy: () => this.turn.running || this.compactingFlag || this.unsettledTurns > 0 || this.goal.evaluating,
      hasQueuedWork: () => this.prompts.hasPending(),
      continueQueue: () => this.prompts.continue(),
      runTurn: (prompt, onStarted) =>
        this.runTurn(prompt, {
          displayPrompt: null,
          materializeHistoryImages: false,
          onStarted,
        }),
      notifyState: () => this.notifyState(),
      ...(notifyResponderDelivery ? { notifyDelivery: notifyResponderDelivery } : {}),
    });
    const unsubscribe = jobs.subscribe((change) => {
      if (change.type === "foreground") {
        if (change.ownerSessionId !== this.sessionIdValue || !jobs.backgroundShell) return;
        const { toolEventId, jobId } = change;
        this.deps.emit(this.sequencer.build("foreground-shell", { toolEventId, jobId }, undefined));
        return;
      }
      responder.handleChange(change);
      this.goal.scheduleWake();
    });
    this.disposables.add({ dispose: unsubscribe });
    return responder;
  }

  get workspace(): SessionWorkspace | undefined {
    return getActiveSessionWorkspace();
  }

  get sessionId(): SessionId {
    return this.sessionIdValue;
  }

  get promptHistory(): SessionPromptStore {
    return this.promptHistoryValue;
  }

  changesReport(): SessionChangesReport {
    return this.changeLedger.snapshot();
  }

  isPromptHistoryEnabled(): boolean {
    return !this.deps.noHistory && !getConfig().privateMode;
  }

  async ensurePromptHistory(): Promise<void> {
    if (!this.isPromptHistoryEnabled()) return;
    const store = this.promptHistoryValue;
    const generation = this.lifecycleGeneration;
    await store.flush().catch((error) => this.reportPromptHistoryError(error, generation));
    if (generation !== this.lifecycleGeneration || store !== this.promptHistoryValue || !this.isPromptHistoryEnabled()) return;
    await this.seedPromptHistory();
    for (const input of this.pendingPromptWrites.keys()) {
      if (generation !== this.lifecycleGeneration || store !== this.promptHistoryValue || !this.isPromptHistoryEnabled()) return;
      await this.appendCapturedPrompt(input);
    }
    await store.flush();
  }

  resetPromptHistory(): void {
    this.promptHistoryValue = new SessionPromptStore(this.sessionIdValue);
    this.promptHistoryErrorReported = false;
    this.pendingPromptWrites = new Map();
    this.legacyPromptSource = undefined;
    this.namer.restore(this.sessionTitle);
  }

  getState(): SessionState {
    const { contextSnapshot, contextUsage, contextChip, contextLimit } =
      this.contextUsageProjection();
    const subagentRuns = this.subagentsValue.list();
    const subagents: SubagentsRuntimeState = {
      enabled: this.subagentsValue.enabled,
      running: subagentRuns.filter((run) => run.status === "running" || run.status === "stopping").length,
      settled: subagentRuns.filter((run) => run.status !== "running" && run.status !== "stopping").length,
      total: subagentRuns.length,
      pendingDelivery: subagentRuns.filter(
        (run) => run.status !== "running" && run.status !== "stopping" && !run.resultAcknowledged,
      ).length,
      implementing: subagentRuns.filter((run) => run.mode === "implement" && (run.status === "running" || run.status === "stopping")).length,
      awaitingIntegration: subagentRuns.filter(subagentAwaitsIntegration).length,
    };
    return {
      sessionId: this.sessionIdValue,
      mode: this.mode,
      identity: this.identityValue,
      provider: this.provider,
      model: this.model,
      running: this.turn.running,
      followUpMode: this.followUpMode,
      thinking: this.thinkingValue,
      compacting:
        this.compactingFlag ||
        (this.turn.running && this.activeCompactions.size > 0),
      historyLength: this.history.length,
      queued: this.prompts.snapshot(),
      responder: this.responder?.getState() ?? IDLE_RESPONDER_STATE,
      subagents,
      title: this.sessionTitle,
      contextSnapshot,
      contextUsage,
      contextChip,
      contextLimit,
      generation: this.generation,
      goal: this.goal.view(),
    };
  }

  private contextUsageProjection(): ContextProjection {
    return this.projectContext(this.usageTarget, this.contextSnapshot);
  }

  private get contextLimitTokens(): number | undefined {
    return customContextLimit(this.provider, this.model);
  }

  private get usageTarget(): ContextUsageTarget {
    const config = getConfig();
    const provider = this.provider ?? config.defaultProvider;
    const model = this.model ?? getProviderModel(provider);
    const contextLimitTokens = customContextLimit(provider, model);
    return {
      provider,
      model,
      ...(contextLimitTokens ? { contextLimitTokens } : {}),
    };
  }

  private contextTimestamp(): number {
    return this.deps.clock?.now() ?? Date.now();
  }

  private setContextSnapshot(snapshot: ContextSnapshotV1 | undefined): void {
    this.contextSnapshot = snapshot;
  }

  private resolveContextSnapshot(): ContextSnapshotV1 | undefined {
    return resolveSnapshot(this.usageTarget, this.contextSnapshot);
  }

  private requestScopedContextTokens(): number | undefined {
    const snapshot = this.contextSnapshot;
    if (!snapshot || snapshot.contextTokens <= 0) return undefined;
    return snapshot.contextTokens;
  }

  private requestScopedContextMeasurement(): "provider-reported" | "estimated" | undefined {
    const snapshot = this.contextSnapshot;
    if (!snapshot || snapshot.contextTokens <= 0) return undefined;
    return isProviderMeasuredPrecision(snapshot.precision)
      ? "provider-reported"
      : "estimated";
  }

  private providerReportedContextTokens(): number | undefined {
    const snapshot = this.contextSnapshot;
    const attempt = snapshot?.attempt;
    if (
      !snapshot ||
      !isProviderMeasuredPrecision(snapshot.precision) ||
      snapshot.scope !== "provider-request" ||
      snapshot.contextTokens <= 0 ||
      attempt?.kind !== "generation" ||
      attempt.provider !== this.provider ||
      attempt.model !== this.model
    ) {
      return undefined;
    }
    const reasoningTokens =
      snapshot.reasoning.kind === "reported" ? snapshot.reasoning.outputTokens ?? 0 : 0;
    return (
      snapshot.contextTokens +
      Math.max(0, snapshot.lastCompletionTokens - reasoningTokens)
    );
  }

  recordTokenUsage(
    usage: TokenUsage,
    model?: string,
    provider?: ProviderId,
    attempt?: ContextAttemptReference,
    api?: string | undefined,
    auxiliary = false,
    subagentId?: string,
  ): void {
    if (auxiliary) {
      this.usageLedger.record(usage, provider ?? this.provider, model ?? this.model, api, subagentId);
      this.setContextSnapshot(
        recordAuxiliaryUsageSnapshot(this.usageTarget, this.contextSnapshot, usage),
      );
      this.notifyState();
      return;
    }
    if (provider !== undefined) this.provider = provider;
    if (model !== undefined) this.model = model;
    this.usageLedger.record(usage, this.provider, this.model, api);
    this.setContextSnapshot(
      recordContextUsageSnapshot(
        this.usageTarget,
        this.contextSnapshot,
        usage,
        attempt,
        () => this.contextTimestamp(),
      ),
    );
    this.notifyState();
  }

  usageReport(): SessionUsageReport {
    return this.usageLedger.report(promptCacheReading(this.lastMainRequestSnapshot));
  }

  noteContextCompacted(
    afterTokens?: number,
    scope: "message-history" | "assembled-request" = "assembled-request",
    compactionId?: string,
  ): void {
    if (compactionId && compactionId === this.lastContextCompactionId) return;
    this.setContextSnapshot(
      compactedContextSnapshot(
        this.usageTarget,
        this.contextSnapshot,
        this.history,
        afterTokens,
        scope,
        () => this.contextTimestamp(),
      ),
    );
    if (compactionId) this.lastContextCompactionId = compactionId;
    this.notifyState();
  }

  get messages(): readonly ChatMessage[] {
    return this.history;
  }

  private get history(): ChatMessage[] {
    return this.historyValue;
  }

  private set history(messages: ChatMessage[]) {
    this.historyValue = messages;
    this.historyVersion += 1;
  }

  subscribe(listener: SessionStateListener): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  notifyExternalUpdate(): void {
    this.notifyState();
  }

  setProvider(provider: ProviderId | undefined): void {
    this.provider = provider;
    this.contentVersion += 1;
    this.generation = undefined;
    this.lastMainRequestSnapshot = undefined;
    this.setContextSnapshot(contextSnapshotForRoute(this.usageTarget, this.contextSnapshot));
    clearTextOnlyModels();
    this.refreshProviderCatalog();
    publishRouteReasoningVocabulary(provider, this.model);
    this.notifyState();
  }

  setContextLimitTokens(limit: number | undefined): void {
    setCustomContextLimit(this.provider, this.model, limit);
    this.setContextSnapshot(this.resolveContextSnapshot());
    this.notifyState();
  }

  setModel(model: string | undefined): void {
    this.model = model;
    this.contentVersion += 1;
    this.generation = undefined;
    this.lastMainRequestSnapshot = undefined;
    this.setContextSnapshot(contextSnapshotForRoute(this.usageTarget, this.contextSnapshot));
    clearTextOnlyModels();
    this.refreshProviderCatalog();
    publishRouteReasoningVocabulary(this.provider, model);
    this.notifyState();
  }

  private get effectiveProvider(): ProviderId {
    return this.provider ?? getConfig().defaultProvider;
  }

  private refreshProviderCatalog(provider = this.provider): void {
    if (!provider) return;
    const generation = this.lifecycleGeneration;
    void prefetchProviderCatalog(provider).then(() => {
      if (generation !== this.lifecycleGeneration || provider !== this.effectiveProvider) return;
      this.setContextSnapshot(this.resolveContextSnapshot());
      this.notifyState();
    });
  }

  setMode(mode: Mode): void {
    if (mode !== identityMode(this.identityValue, mode)) return;
    this.mode = mode;
    this.subagentsValue.setImplementationAllowed(mode === "agent");
    this.reconcileSubagentCapacity();
    this.notifyState();
    this.goal.scheduleWake();
  }

  get identity(): Identity {
    return this.identityValue;
  }

  setIdentity(identity: Identity, options?: { persistDefault?: boolean }): boolean {
    if (identity === this.identityValue) return false;
    if (this.turn.running || this.compactingFlag || this.activeCompactions.size > 0) return false;
    const blocker = this.identitySwitchBlocker();
    if (blocker) {
      this.notice("warn", blocker);
      return false;
    }
    this.identityValue = identity;
    this.mode = identityMode(identity, this.mode);
    this.subagentsValue.setImplementationAllowed(this.mode === "agent");
    this.policy.identity = identity;
    this.policy.planApproved.value = false;
    delete this.policy.planContextTracker;
    this.lastMainRequestSnapshot = undefined;
    if (identity === "developer") this.policy.securityReminder = undefined;
    if (options?.persistDefault) setDefaultIdentity(identity);
    this.reconcileSubagentCapacity();
    this.contentVersion += 1;
    this.notifyState();
    void this.persistNow().catch(() => undefined);
    return true;
  }

  private identitySwitchBlocker(): string | undefined {
    const runs = this.subagentsValue.list();
    const live = runs.filter(isLiveSubagentRun).length;
    const paused = runs.filter((run) => run.status === "paused" && (run.recovery === "exact" || Boolean(run.role))).length;
    const queued = this.subagentsValue.pendingResults().length;
    if (!live && !paused && !queued) return undefined;
    return `Cannot switch identity while subagent work remains: ${live} live, ${paused} paused with checkpoints, ${queued} unacknowledged report(s). Stop or finish them and acknowledge the reports first.`;
  }

  loadHistory(messages: readonly ChatMessage[], options: HistoryLoadOptions = {}): void {
    this.beginLifecycleGeneration();
    if (options.identity !== undefined) {
      this.identityValue = resolveIdentity(options.identity);
      this.mode = identityMode(this.identityValue, this.mode);
      this.reconcileSubagentCapacity();
    }
    this.applyRestoredModel(options);
    const healed: ChatMessage[] = messages.map((m) => ({ ...m }));
    repairToolProtocol(healed);
    this.history = healed;
    this.contentVersion = options.alreadyPersisted ? 0 : 1;
    this.persistedVersion = 0;
    this.restoredPreviousTurn = options.previousTurn;
    this.prompts.detach();
    this.spool.clear();
    this.sessionTitle = options.title;
    this.lastContextCompactionId = undefined;
    const restored = restoredContextSnapshot(
      this.usageTarget,
      options.contextUsage,
      () => this.contextTimestamp(),
    );
    this.usageLedger.restore(
      (options.contextUsage as { routeUsage?: unknown } | undefined)?.routeUsage,
    );
    this.setContextSnapshot(restored);
    if (options.sessionId) {
      const nextSessionId = asSessionId(options.sessionId);
      if (nextSessionId !== this.sessionIdValue) this.releaseSessionResources();
      this.sessionIdValue = nextSessionId;
      this.sequencer.rebind(this.sessionIdValue);
      this.policy = createSessionPolicy(this.sessionIdValue, this.identityValue, this.deps.noHistory);
      this.persistence.rebind(options.persistenceRevision);
      void this.deps.interactiveSessions?.activateOwner(this.sessionIdValue).catch(() => undefined);
    } else {
      this.policy.securityReminder = undefined;
    }
    this.policy.identity = this.identityValue;
    this.prompts.rebind();
    this.resetPromptHistory();
    this.changeLedger.restore(options.changes, options.transcript);
    this.lateWork.restore(options.unsyncedItemIds, options.transcript);
    if (this.isPromptHistoryEnabled()) {
      const generation = this.lifecycleGeneration;
      this.legacyPromptSource = () => legacySessionPrompts(messages, options.transcript);
      void this.seedPromptHistory().catch((error) => this.reportPromptHistoryError(error, generation));
    }
    this.replaceSubagents();
    beginSessionWorkspace({
      folderName: options.workspaceFolder,
      code: options.workspaceCode,
    });
    this.settlePersistedResponderResults();
    this.goal.restore();
    this.notifyState();
  }

  private applyRestoredModel({ sessionId, thinking, provider, model }: HistoryLoadOptions): void {
    const switching = sessionId !== undefined && sessionId !== this.sessionIdValue;
    if (switching || thinking) this.thinkingValue = sessionThinking(thinking);
    this.provider = provider;
    this.model = model;
    this.generation = undefined;
    this.lastMainRequestSnapshot = undefined;
    clearTextOnlyModels();
    this.refreshProviderCatalog();
    publishRouteReasoningVocabulary(this.provider, this.model);
  }

  notice(level: NoticeLevel, text: string): void {
    this.deps.emit(this.sequencer.build("notice", { level, text }, undefined));
  }

  setGoal(objective: string): GoalSetResult {
    return this.goal.set(objective);
  }

  pauseGoal(): GoalView | undefined {
    return this.goal.pause();
  }

  resumeGoal(): GoalView | undefined {
    const goal = this.goal.view();
    if (goal?.status === "paused" || goal?.phase === "idle") this.activateUserWork();
    return this.goal.resume();
  }

  clearGoal(): string | undefined {
    return this.goal.clear();
  }

  goalReport(): GoalReport | undefined {
    return this.goal.report();
  }

  private activateUserWork(): void {
    this.responder?.activate();
    this.subagentsValue.resumeDraining();
    this.subagentDelivery.activate();
    this.loopRecovery.clear();
  }

  private goalBackgroundWork(): GoalBackgroundWork {
    const idleForWake = !this.turn.running && !this.compactingFlag && this.unsettledTurns === 0 && !this.goal.evaluating && !this.prompts.hasPending();
    if (idleForWake && this.subagentDelivery.pendingWake && !this.subagentDelivery.pendingDelivery) {
      this.subagentDelivery.scheduleWake();
    }
    const jobs = this.deps.jobs?.running(this.sessionIdValue) ?? [];
    const live = this.subagentsValue.list().filter((run) => run.status === "running" || run.status === "stopping");
    const deliveries = [this.responder?.pendingDelivery, this.subagentDelivery.pendingDelivery];
    return {
      running: [
        ...jobs.filter(isWakeableResponderJob).map((job) => `background job ${job.name ?? job.commandDisplay}`),
        ...live.map((run) => `subagent ${run.title}`),
      ],
      pendingDeliveries: deliveries.filter((delivery) => delivery !== undefined),
    };
  }

  private async evaluateGoal(
    objective: string,
    signal: AbortSignal,
    reserveExcerptRetry: () => boolean,
  ): Promise<GoalVerdict | undefined> {
    const config = getConfig();
    const base = this.lastMainRequestSnapshot;
    const provider = base?.provider ?? this.provider ?? config.defaultProvider;
    const model = base?.model ?? this.model ?? getProviderModel(provider);
    const generation = this.lifecycleGeneration;
    const history = base && this.history.some(message => message.images?.length)
      ? await materializeHistoryImages(this.history, imageBudgetFor(provider, model), signal)
      : this.history;
    const evaluation = await withSessionAffinity(this.sessionIdValue, () =>
      evaluateGoal({
        objective,
        reserveExcerptRetry,
        history,
        baseRequest: base,
        stableSystem: capturedStableSystem(base),
        provider,
        model,
        identity: this.identityValue,
        ...(provider === "codex" ? { thinking: { ...this.thinkingValue } } : {}),
        contextLimitTokens: effectiveContextWindowTokens(provider, model, customContextLimit(provider, model)),
        signal,
        onUsage: (result) => {
          if (generation === this.lifecycleGeneration) this.emitAuxiliaryUsage(result);
        },
      }),
    this.identityValue);
    return evaluation.verdict;
  }

  private emitAuxiliaryUsage(result: CompletionResult): void {
    for (const discarded of claimDiscardedAttemptUsage(result.operationUsage)) {
      this.deps.emit(this.sequencer.build("token-usage", {
        ...discarded.usage,
        provider: discarded.provider,
        model: discarded.model,
        auxiliary: true,
      }, undefined));
    }
    if (!result.usage) return;
    this.deps.emit(this.sequencer.build("token-usage", {
      ...result.usage,
      provider: result.provider,
      model: result.model,
      ...(result.api ? { api: result.api } : {}),
      auxiliary: true,
    }, undefined));
  }

  private loadGoal(): PersistedGoal | undefined {
    if (!this.isPromptHistoryEnabled()) return undefined;
    try {
      return this.deps.persistence.loadGoal?.(this.sessionIdValue);
    } catch (error) {
      this.notice("warn", `could not restore the session goal: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  private saveGoal(goal: PersistedGoal | undefined): void {
    if (!this.isPromptHistoryEnabled()) return;
    try {
      this.deps.persistence.saveGoal?.(this.sessionIdValue, goal);
    } catch (error) {
      this.notice("warn", `could not save the session goal: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  allowTool(name: string): void {
    this.policy.allow.add(name);
  }

  disallowTool(name: string): void {
    this.policy.allow.delete(name);
  }

  allowedTools(): readonly string[] {
    return [...this.policy.allow];
  }

  get subagents(): SubagentManager {
    return this.subagentsValue;
  }

  setOrchestrationEnabled(enabled: boolean): void {
    this.ultraOrchestration = false;
    this.applyOrchestration(enabled);
  }

  setSessionThinking(preference: ReasoningPreference): boolean {
    this.thinkingValue = sessionThinking(preference);
    this.contentVersion++;
    const changedOrchestration = this.setUltraOrchestration(this.thinkingValue.ultra === true);
    this.notifyState();
    return changedOrchestration;
  }

  private setUltraOrchestration(active: boolean): boolean {
    if (active) {
      if (this.subagentsValue.enabled) return false;
      this.applyOrchestration(true);
      this.ultraOrchestration = true;
      return true;
    }
    if (!this.ultraOrchestration) return false;
    this.ultraOrchestration = false;
    this.applyOrchestration(false);
    return true;
  }

  private applyOrchestration(enabled: boolean): void {
    if (!enabled) this.subagentDelivery.deactivate();
    this.subagentsValue.setEnabled(enabled);
    this.reconcileSubagentCapacity();
    if (enabled) this.subagentDelivery.activate();
  }

  private reconcileSubagentCapacity(): void {
    const active = isHackerOrchestrationActive({
      identity: this.identityValue,
      mode: this.mode,
      isPlanMode: this.mode === "plan",
      orchestrationEnabled: this.subagentsValue.enabled,
      featureEnabled: isHackerOrchestrationFeatureEnabled(getConfig()),
    });
    this.subagentsValue.reconcileHackerCapacity(active);
  }

  private actionableSubagent(id: string): SubagentRun {
    const run = this.subagentsValue.get(id);
    if (!run) throw new Error(`Unknown subagent: ${id}`);
    if (run.mode === "implement" && this.mode !== "agent") throw new Error("Switch to agent mode to direct or integrate implementation work.");
    return run;
  }

  async integrateSubagent(id: string, action: SubagentIntegrateAction): Promise<SubagentRun> {
    const { attempt } = this.actionableSubagent(id);
    const run = await this.subagentsValue.integrate(id, action, attempt);
    this.notifyState();
    return run;
  }

  messageSubagent(id: string, text: string): void {
    this.actionableSubagent(id);
    this.subagentsValue.resumeDraining();
    this.subagentsValue.send(id, { text, from: "user" });
    this.subagentDelivery.activate();
  }

  pauseSubagent(id: string): void {
    this.subagentsValue.pause(id);
  }

  stopSubagent(id: string): SubagentStopOutcome {
    return this.subagentsValue.stop(id, undefined, "user");
  }

  restartSubagent(id: string): void {
    const run = this.actionableSubagent(id);
    if (awaitsPauseDecision(run) && !run.inbox?.length) throw new Error("This agent paused for direction. Send it a message naming the remaining work.");
    this.subagentsValue.restart(id, undefined, { attempt: run.attempt });
    this.subagentDelivery.activate();
  }

  private createSubagents(): SubagentManager {
    const policy = this.policy;
    const manager = new SubagentManager(this.sessionIdValue, {
      identity: () => this.identityValue,
      mainThinking: () => (this.provider && this.model ? { provider: this.provider, model: this.model, thinking: this.thinkingValue } : undefined),
      ...(this.deps.noHistory ? {} : { store: createSubagentStore() }),
      onOperationUsage: (snapshot, subagentId) => this.recordAuxiliaryOperation(snapshot, subagentId),
      authorize: (call, decision, origin) => this.authorizeSubagentTool(policy, call, decision, origin),
      requestSecret: this.deps.requestSecret && (request => this.requestSecret(request)),
      mcp: this.deps.mcp,
      askUser: this.deps.askUser,
      acquirePrompt: signal => (policy.promptMutex ??= createPromptMutex()).acquire(signal),
      engagementPolicy: () => (policy.engagementPolicy ??= new EngagementPolicyEngine()),
    });
    manager.setImplementationAllowed(this.mode === "agent");
    this.ultraOrchestration = this.thinkingValue.ultra === true;
    if (this.ultraOrchestration) manager.setEnabled(true);
    manager.reconcileHackerCapacity(isHackerOrchestrationActive({
      identity: this.identityValue,
      mode: this.mode,
      isPlanMode: this.mode === "plan",
      orchestrationEnabled: manager.enabled,
      featureEnabled: isHackerOrchestrationFeatureEnabled(getConfig()),
    }));
    return manager;
  }

  private async requestSecret(request: SecretRequest): Promise<string | undefined> {
    const release = await (this.policy.promptMutex ??= createPromptMutex()).acquire(request.signal);
    try {
      if (request.signal?.aborted) return;
      return await this.deps.requestSecret?.(request);
    } finally {
      release();
    }
  }

  private async authorizeSubagentTool(policy: SessionPolicy, call: ToolCall, decision: RiskDecision, origin: PromptOrigin = {}): Promise<boolean> {
    const active = () => this.policy === policy && !origin.signal?.aborted;
    if (!active() || decision.level === "block") return false;
    const confirm = this.deps.confirm;
    const release = await (policy.promptMutex ??= createPromptMutex()).acquire(origin.signal);
    try {
      if (!active()) return false;
      if (!(await ensurePentestAuthorization(call, false, policy, confirm, origin))) return false;
      if (!active()) return false;
      const approved = await this.confirmWorkerOperation(policy, call, decision, origin);
      return active() && approved;
    } finally {
      release();
    }
  }

  private async confirmWorkerOperation(policy: SessionPolicy, call: ToolCall, decision: RiskDecision, origin: PromptOrigin): Promise<boolean> {
    const confirm = this.deps.confirm;
    if (requiresWorkerConsent(call)) return confirm?.confirmTool(call, { ...origin, reason: decision.reason }) ?? false;
    if (decision.level === "safe" && filesystemPermission(call, getConfig().permissions) !== "confirm") return true;
    const role = policy.identity === "hacker" ? "hacker" : "implementation";
    return confirmToolExecution(call, false, policy, confirm, { ...origin, reason: `Requested by a ${role} subagent: ${decision.reason}` });
  }

  private recordAuxiliaryOperation(snapshot: OperationUsageSnapshot, subagentId: string): void {
    for (const attempt of knownAttemptUsage(snapshot)) {
      this.recordTokenUsage(attempt.usage, attempt.model, attempt.provider, undefined, undefined, true, subagentId);
    }
  }

  private replaceSubagents(): void {
    this.subagentDelivery.deactivate();
    this.subagentsValue.dispose();
    this.subagentsValue = this.createSubagents();
    this.policy.subagents = this.subagentsValue;
    this.subagentDelivery.bind(this.subagentsValue);
  }

  reset(options: { mintNewId?: boolean; identity?: Identity } = {}): void {
    this.beginLifecycleGeneration();
    if (options.identity !== undefined) this.identityValue = resolveIdentity(options.identity);
    this.mode = identityMode(this.identityValue, this.mode);
    this.sequencer.rebind(this.sessionIdValue);
    this.history = [];
    this.contentVersion = 0;
    this.persistedVersion = 0;
    this.restoredPreviousTurn = undefined;
    if (options.mintNewId) this.prompts.detach();
    else this.prompts.clear();
    this.sessionTitle = undefined;
    this.setContextSnapshot(undefined);
    this.lastContextCompactionId = undefined;
    this.usageLedger.clear();
    this.spool.clear();
    if (options.mintNewId) {
      this.releaseSessionResources();
      this.sessionIdValue = asSessionId(mintSessionId());
      this.sequencer.rebind(this.sessionIdValue);
      this.persistence.newSession();
      void this.deps.interactiveSessions?.activateOwner(this.sessionIdValue).catch(() => undefined);
      beginSessionWorkspace();
      this.provider = undefined;
      this.model = undefined;
      this.thinkingValue = sessionThinking();
      this.lastMainRequestSnapshot = undefined;
      publishRouteReasoningVocabulary(this.provider, this.model);
    }
    this.resetPromptHistory();
    this.changeLedger.restore();
    this.lateWork.clear();
    this.policy = createSessionPolicy(this.sessionIdValue, this.identityValue, this.deps.noHistory);
    this.replaceSubagents();
    this.notifyState();
  }

  restoreMessages(
    messages: readonly ChatMessage[],
    contextSnapshot?: ContextSnapshotV1 | ContextUsageSnapshot | undefined,
  ): void {
    this.history = [...messages];
    this.contentVersion += 1;
    this.lastMainRequestSnapshot = undefined;
    this.lastContextCompactionId = undefined;
    const restored = restoredContextSnapshot(
      this.usageTarget,
      contextSnapshot,
      () => this.contextTimestamp(),
    );
    if (restored) {
      this.setContextSnapshot(restored);
    } else {
      this.setContextSnapshot(undefined);
    }
    this.notifyState();
  }

  private compactionSource() {
    const provider = this.provider ?? getConfig().defaultProvider;
    const model = this.model ?? getProviderModel(provider);
    const contextLimitTokens = customContextLimit(provider, model);
    const thinking = { ...this.thinkingValue };
    return {
      provider,
      model,
      identity: this.identityValue,
      history: [...this.history],
      contextLimitTokens,
      requestTokensBefore: this.requestScopedContextTokens(),
      requestTokensBeforeMeasurement: this.requestScopedContextMeasurement(),
      successfulRequest: this.lastMainRequestSnapshot,
      requestSettings: { provider, model, thinking },
      requestPrefix: this.deps.agent.requestPrefix?.(
        { provider, model, mode: this.mode, contextLimitTokens, thinking, identity: this.identityValue },
        this.policy,
      ),
    };
  }

  private finishCompaction(generation: number, outcome: CompactionOutcome): void {
    if (generation === this.lifecycleGeneration) {
      this.compactingFlag = false;
      this.compactAbort = undefined;
    }
    this.notifyState();
    if (generation === this.lifecycleGeneration && !this.closing) {
      this.prompts.settleCompaction(outcome);
    }
    this.responder?.scheduleWake();
    this.subagentDelivery.scheduleWake();
    this.goal.scheduleWake();
  }

  private async runCompaction(
    source: ReturnType<SessionController["compactionSource"]>,
    sessionTranscript: string | undefined,
    keepRecent: number,
    options: { purpose?: "default" | "plan-implement" | undefined; persist?: boolean | undefined },
    abortController: AbortController,
    generation: number,
    version: number,
    compactionId: string,
  ): Promise<SessionCompactResult> {
    const durableEnvelope = await this.compactionEnvelope(source.history);
    const history = source.history.some(message => message.images?.length)
      ? await materializeHistoryImages(source.history, imageBudgetFor(source.provider, source.model), abortController.signal)
      : source.history;
    const continuationPrefix = options.purpose === "plan-implement"
      ? this.deps.agent.requestPrefix?.({
          provider: source.provider, model: source.model, mode: "agent",
          contextLimitTokens: source.contextLimitTokens, thinking: source.requestSettings.thinking,
          identity: this.identityValue,
        }, this.policy)
      : undefined;
    const projectRoot = getActiveProjectRoot();
    const skillScanInput = { cwd: safeCwd(), ...(projectRoot ? { projectRoot } : {}) };
    const instructions = await loadAgentInstructions(skillScanInput).catch(() => undefined);
    const subagentIndexBlock = loadSubagentIndexBlock([projectRoot, skillScanInput.cwd, ...this.subagentsValue.knownIndexDirs()]);
    const orchestration = this.subagentsValue.enabled;
    return withSessionAffinity(this.sessionIdValue, () =>
      runSessionCompaction({
        ...source,
        history,
        sessionTranscript,
        keepRecent,
        signal: abortController.signal,
        purpose: options.purpose,
        continuationPrefix,
        durableEnvelope,
        ...(instructions ? { agentInstructionsBlock: instructions.block } : {}),
        subagentIndexBlock,
        orchestration,
        skillScanInput,
        persist: options.persist !== false,
        compactionId,
        sequencer: this.sequencer,
        emit: this.deps.emit,
        isCurrent: () => generation === this.lifecycleGeneration && version === this.historyVersion &&
          source.contextLimitTokens === customContextLimit(source.provider, source.model),
        sameSession: () => generation === this.lifecycleGeneration,
        commit: (result, reported) => this.commitCompaction(result, reported, compactionId),
        persistNow: () => this.persistNow(),
      }),
    this.identityValue);
  }

  private commitCompaction(result: CompactResult, reported: ReportedCompaction, compactionId: string): void {
    this.history = pathBackedMessages(result.messages);
    if (result.summarized) {
      this.contentVersion += 1;
      this.lastMainRequestSnapshot = undefined;
      resetSecurityReminderState(this.policy, reported.afterTokens);
      this.noteContextCompacted(reported.afterTokens, reported.scope, compactionId);
    }
    this.notifyState();
  }

  async compact(
    sessionTranscript?: string,
    keepRecent = 2,
    signal?: AbortSignal,
    options: {
      purpose?: "default" | "plan-implement" | undefined;
      persist?: boolean | undefined;
    } = {},
  ): Promise<SessionCompactResult> {
    if (this.turn.running) throw new Error("a turn is already running");
    if (this.compactingFlag) throw new Error("compaction already in progress");

    const source = this.compactionSource();
    const generation = this.lifecycleGeneration;
    const version = this.historyVersion;
    const compactionId = String(this.sequencer.ids.message());
    const abortController = new AbortController();
    this.compactingFlag = true;
    this.compactAbort = abortController;
    if (signal?.aborted) abortController.abort();
    else signal?.addEventListener("abort", () => abortController.abort(), { once: true });
    this.notifyState();
    let outcome: CompactionOutcome = "failed";
    try {
      const result = await this.runCompaction(source, sessionTranscript, keepRecent, options, abortController, generation, version, compactionId);
      outcome = "completed";
      return result;
    } catch (error) {
      outcome = isAbortError(error, abortController.signal) ? "aborted" : "failed";
      throw error;
    } finally {
      this.finishCompaction(generation, outcome);
    }
  }

  private compactionEnvelopePorts(
    history: readonly ChatMessage[],
  ): CompactionDurableEnvelopePorts {
    const sessionId = this.sessionIdValue;
    const jobs = this.deps.jobs;
    return {
      messages: history,
      loadPlan: () => this.deps.persistence.loadPlan(sessionId),
      getProjectRoot: getActiveProjectRoot,
      detectPackageManager,
      getPendingNotifications: () => jobs?.pendingNotifications(sessionId) ?? [],
      getRunningJobs: () => jobs?.running(sessionId) ?? [],
      getRecentJobs: () => jobs?.recent?.(12, sessionId) ?? [],
      getSubagents: () => this.subagentsValue.list(),
      getOrchestration: () => collectManagerOrchestrationState(
        this.subagentsValue,
        isHackerOrchestrationActive({
          identity: this.identityValue,
          mode: this.mode,
          isPlanMode: this.mode === "plan",
          orchestrationEnabled: this.subagentsValue.enabled,
          featureEnabled: isHackerOrchestrationFeatureEnabled(getConfig()),
        }),
      ),
    };
  }

  private compactionEnvelope(history: readonly ChatMessage[]): Promise<string | undefined> {
    return createCompactionDurableEnvelopeBuilder(
      this.compactionEnvelopePorts(history),
    )();
  }

  async carriedWork(): Promise<string | undefined> {
    return summarizeCarriedWork(
      await collectCompactionEnvelopeInput(this.compactionEnvelopePorts(this.history)),
    );
  }

  private settlePersistedResponderResults(): void {
    settlePersistedResponderResults({
      jobs: this.deps.jobs,
      sessionId: this.sessionIdValue,
      history: this.history,
    });
  }

  private continuationCheckpoint(): PreviousTurnSignal | undefined {
    if (this.activeTurnGeneration === this.lifecycleGeneration) {
      return { status: "error", reason: "the previous process stopped before the turn settled" };
    }
    return previousTurnSignal(this.lastTurnResult) ?? this.restoredPreviousTurn;
  }

  canResumeFromHistory(): boolean {
    return (
      !this.deps.noHistory &&
      !getConfig().privateMode &&
      hasPersistableHistory(this.history)
    );
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    this.responder?.deactivate();
    this.subagentDelivery.deactivate();
    this.goal.halt();
    this.abort("session is closing");
    this.prompts.detach();
    if (this.unsettledTurns > 0) {
      let finish: () => void = () => undefined;
      const settled = new Promise<void>((resolve) => { finish = resolve; });
      this.settledWaiters.add(finish);
      const timer = setTimeout(finish, 2_000);
      try { await settled; }
      finally {
        clearTimeout(timer);
        this.settledWaiters.delete(finish);
      }
    }
    this.goal.checkpoint();
    await this.persistNow();
  }

  async persistNow(name?: string): Promise<void> {
    if (this.deps.noHistory || getConfig().privateMode) {
      this.settlePersistedResponderResults();
      return;
    }
    const generation = this.lifecycleGeneration;
    if (!hasPersistableHistory(this.history)) {
      return;
    }
    if (name) {
      this.sessionTitle = name;
      this.namer.markManual();
    }
    if (!name && this.contentVersion === this.persistedVersion) {
      await this.promptHistoryValue.flush().catch(() => undefined);
      this.settlePersistedResponderResults();
      return;
    }
    const version = this.contentVersion;

    const contextSnapshot = this.resolveContextSnapshot();
    this.setContextSnapshot(contextSnapshot);
    const contextUsage = persistedContextUsage(
      contextSnapshot,
      this.usageLedger.persist(),
    );
    const persistedHistory = projectToolHistory(this.history).messages;
    const workspace = getActiveSessionWorkspace();
    const changes = this.changeLedger.snapshot().files;
    const unsyncedItemIds = this.lateWork.unsyncedIds;
    const saved = this.persistence.save(persistedHistory, {
      sessionId: this.sessionIdValue,
      name: name ?? this.sessionTitle,
      transcript: this.deps.getTranscriptSnapshot?.(),
      ...(changes.length > 0 ? { changes } : {}),
      previousTurn: this.continuationCheckpoint() ?? null,
      ...(this.provider ? { provider: this.provider } : {}),
      ...(this.model ? { model: this.model } : {}),
      thinking: { ...this.thinkingValue },
      identity: this.identityValue,
      location: {
        cwd: safeCwd(),
        ...(workspace ? { workspaceFolder: workspace.folderName, workspaceCode: workspace.code } : {}),
      },
      ...(contextUsage ? { contextUsage } : {}),
      ...(unsyncedItemIds.length > 0 ? { unsyncedItemIds } : {}),
    });
    const [merge] = await Promise.all([saved, this.promptHistoryValue.flush().catch(() => undefined)]);
    if (generation !== this.lifecycleGeneration) return;
    this.persistedVersion = version;
    this.settlePersistedResponderResults();
    this.lateWork.accept(merge);
  }

  private canAbsorbLateWork(): boolean {
    return !this.closing && !this.turn.running && !this.compactingFlag && !this.deps.noHistory &&
      !getConfig().privateMode && hasPersistableHistory(this.history);
  }

  estimateContext(): { messages: number; tokens: number } {
    const snapshot = this.resolveContextSnapshot();
    return {
      messages: this.history.length,
      tokens: snapshot?.contextTokens ?? 0,
    };
  }

  async cancelAll(): Promise<ToolResult> {
    this.responder?.invalidateWake();
    this.subagentDelivery.deactivate();
    this.goal.interrupt(this.turn.running);
    this.prompts.preservePendingPriority();
    this.turn.abort();
    this.compactAbort?.abort();
    const stopped = this.subagentsValue.stopAll();
    this.notifyState();
    const [jobs, interactive] = await Promise.all([
      this.deps.jobs?.cancelAll(this.sessionIdValue),
      this.deps.interactiveSessions?.cancelOwner(this.sessionIdValue),
    ]);
    const result = mergeCancelAllResult(jobs, interactive);
    return stopped > 0
      ? { ...result, output: `${result.output}\nRequested stop for ${stopped} subagent(s).` }
      : result;
  }

  private releaseSessionResources(): void {
    forgetPrivateFindings(this.sessionIdValue);
    void this.deps.interactiveSessions
      ?.beginCloseOwner(this.sessionIdValue)
      .catch(() => undefined);
  }

  toggleFollowUpMode(): boolean {
    if (!this.turn.running) return false;
    this.followUpMode = otherFollowUpMode(this.followUpMode);
    this.notifyState();
    return true;
  }

  enqueue(prompt: string, opts?: QueuedPromptOptions): void {
    this.goal.noteUserPrompt();
    this.prompts.enqueue(prompt, opts);
  }

  queued(): readonly string[] {
    return this.prompts.snapshot();
  }

  removeQueued(index: number): void {
    this.prompts.remove(index);
  }

  takeQueued(index: number): string | undefined {
    return this.prompts.take(index);
  }

  editQueued(index: number, text: string): void {
    this.prompts.edit(index, text);
  }

  reorderQueued(fromIndex: number, toIndex: number): void {
    this.prompts.reorder(fromIndex, toIndex);
  }

  sendQueuedNow(index: number): void {
    this.prompts.sendNow(index);
  }

  abort(reason?: string): void {
    const turnRunning = this.turn.running;
    this.turn.abort(reason);
    this.compactAbort?.abort();
    if (reason !== "steer" && !this.closing) this.goal.interrupt(turnRunning);
  }

  async continueQueue(): Promise<void> {
    await this.prompts.continue();
  }

  setPlanApproved(value: boolean): void {
    this.policy.planApproved.value = value && this.identityValue !== "hacker";
  }

  isPlanApproved(): boolean {
    return this.policy.planApproved.value;
  }

  onTurnEnd(listener: TurnEndListener): () => void {
    this.turnEndListeners.add(listener);
    return () => this.turnEndListeners.delete(listener);
  }

  async submit(prompt: string, opts?: TurnDisplayOptions): Promise<TurnResult> {
    this.activateUserWork();
    this.goal.noteUserPrompt();
    return this.prompts.submit(prompt, opts);
  }

  async drain(): Promise<TurnResult[]> {
    return this.prompts.drain();
  }

  private async runTurn(prompt: string, opts?: SessionTurnOptions): Promise<TurnResult> {
    const config = getConfig();
    const provider = this.provider ?? config.defaultProvider;
    const model = this.model ?? getProviderModel(provider);
    const input: TurnRequestInput = {
      prompt,
      thinking: this.thinkingValue,
      mode: this.mode,
      identity: this.identityValue,
      provider,
      model,
      history: this.history,
      materializeImages: opts?.materializeHistoryImages !== false,
      displayPrompt: opts?.displayPrompt === null ? null : attachmentDisplayText(opts?.displayPrompt ?? prompt),
      previousTurn: this.continuationCheckpoint(),
      previousSuccessfulRequest: this.lastMainRequestSnapshot,
      contextLimitTokens: this.contextLimitTokens,
      getContextLimitTokens: customContextLimit,
    };
    const turnGeneration = this.lifecycleGeneration;
    const effort = this.thinkingValue.enabled ? this.thinkingValue.effort : "off";
    this.captureTurnPrompt(input, effort, opts);
    this.activeTurnGeneration = turnGeneration;
    this.followUpMode = "steer";
    const steering = this.prompts.beginSteering((entry) =>
      this.captureTurnPrompt({ ...input, prompt: entry.text }, effort, entry));
    const steerable: TurnRequestInput = { ...input, steering };
    this.unsettledTurns += 1;
    try {
      const pending = this.turn.run(steerable, this.turnOptions(steerable, turnGeneration, opts));
      this.notifyState();
      const result = await pending;
      await this.finishTurn(result, turnGeneration);
      return result;
    } finally {
      steering.dispose();
      this.unsettledTurns -= 1;
      if (this.unsettledTurns === 0) {
        for (const finish of this.settledWaiters) finish();
        this.settledWaiters.clear();
      }
      this.responder?.scheduleWake();
      this.subagentDelivery.scheduleWake();
      this.goal.scheduleWake();
    }
  }

  private captureTurnPrompt(input: TurnRequestInput, effort: SessionPromptInput["effort"], opts?: SessionTurnOptions): void {
    if (!this.isPromptHistoryEnabled() || opts?.displayPrompt === null || opts?.internal) return;
    const prompts = opts?.historyPrompts ?? [opts?.displayPrompt ?? input.prompt];
    for (const content of prompts) {
      if (!content.trim() || isInternalChatMessage({ role: "user", content })) continue;
      void this.appendCapturedPrompt({ content, timestamp: this.contextTimestamp(), provider: input.provider, model: input.model, effort })
        .catch(() => undefined);
    }
  }

  private turnOptions(input: TurnRequestInput, turnGeneration: number, opts?: SessionTurnOptions): TurnRunOptions {
    const { provider, model } = input;
    return {
      prepareRequest: async (signal) => {
        this.refreshProviderCatalog(provider);
        if (provider === "opencode-go" || usesLiveCatalog(provider)) {
          await prefetchProviderCatalog(provider, { beforeTurn: true, signal });
        }
        signal.throwIfAborted();
        this.setContextSnapshot(this.resolveContextSnapshot());
        const built = await buildTurnRequest({ ...input, signal, providerReportedContextTokens: this.providerReportedContextTokens() });
        signal.throwIfAborted();
        if (built.fallbackReason) this.notice("info", built.fallbackReason);
        for (const issue of built.imageIssues) this.notice("warn", issue);
        const lateWorkNote = this.lateWork.takeNote();
        return lateWorkNote ? { ...built.request, prompt: `${lateWorkNote}\n\n${built.request.prompt}` } : built.request;
      },
      confirm: this.deps.confirm,
      requestSecret: this.deps.requestSecret && (request => this.requestSecret(request)),
      askUser: this.deps.askUser,
      session: this.policy,
      onMessages: (messages) => {
        if (turnGeneration !== this.lifecycleGeneration) return;
        this.history = pathBackedMessages(messages);
        this.contentVersion += 1;
        this.notifyState();
        this.scheduleAutosave();
      },
      onSuccessfulRequest: (snapshot) => {
        if (turnGeneration !== this.lifecycleGeneration) return;
        this.lastMainRequestSnapshot = snapshot;
      },
      onRequestSnapshotInvalidated: () => {
        if (turnGeneration === this.lifecycleGeneration) this.lastMainRequestSnapshot = undefined;
      },
      onGeneration: (metrics) => {
        if (turnGeneration !== this.lifecycleGeneration || this.effectiveProvider !== provider ||
            (this.model ?? getProviderModel(provider)) !== model) return;
        this.setGenerationProgress(metrics);
      },
      onStarted: opts?.onStarted,
      onSubmitted: () => {
        if (turnGeneration === this.lifecycleGeneration) opts?.onSubmitted?.();
      },
    };
  }

  private setGenerationProgress(metrics: GenerationProgress | undefined): void {
    if (metrics && generationTokensPerSecond(metrics) === undefined) return;
    const current = this.generation;
    if (current?.outputTokens === metrics?.outputTokens && current?.durationMs === metrics?.durationMs &&
        current?.estimated === metrics?.estimated && current?.phase === metrics?.phase) return;
    this.generation = metrics && { ...metrics };
    this.notifyState();
  }

  private async finishTurn(result: TurnResult, turnGeneration: number): Promise<void> {
    if (this.activeTurnGeneration === turnGeneration) this.activeTurnGeneration = undefined;
    this.notifyState();
    this.responder?.scheduleWake();
    const sameGeneration = turnGeneration === this.lifecycleGeneration;
    if (sameGeneration) {
      this.lastTurnResult = result;
      this.restoredPreviousTurn = undefined;
      if (!this.closing) {
        this.loopRecovery.handle(result);
        this.goal.handleTurnEnd(result);
      }
      await this.persistNow();
    }
    for (const listener of this.turnEndListeners) listener(result);
    if (sameGeneration && !this.closing) this.prompts.settle(result);
  }

  private scheduleAutosave(): void {
    if (this.deps.noHistory || getConfig().privateMode) return;
    if (!hasPersistableHistory(this.history)) return;
    const now = Date.now();
    if (now - this.lastAutosaveAt < SessionController.AUTOSAVE_MIN_MS) return;
    if (this.autosaveInFlight) return;
    this.lastAutosaveAt = now;
    this.autosaveInFlight = true;
    void this.persistNow()
      .catch(() => undefined)
      .finally(() => {
        this.autosaveInFlight = false;
      });
  }

  private async seedPromptHistory(): Promise<void> {
    const source = this.legacyPromptSource;
    if (!source) return;
    const store = this.promptHistoryValue;
    await store.seed(source());
    if (store === this.promptHistoryValue && source === this.legacyPromptSource) {
      this.legacyPromptSource = undefined;
    }
  }

  private appendCapturedPrompt(input: SessionPromptInput): Promise<void> {
    const pending = this.pendingPromptWrites;
    const active = pending.get(input);
    if (active) return active;
    const generation = this.lifecycleGeneration;
    const store = this.promptHistoryValue;
    const write = store.append(input).then(() => {
      pending.delete(input);
      if (generation === this.lifecycleGeneration && store === this.promptHistoryValue) {
        this.namer.noteUserPrompt(true);
      }
    }).catch((error) => {
      pending.set(input, undefined);
      this.reportPromptHistoryError(error, generation);
      throw error;
    });
    pending.set(input, write);
    return write;
  }

  private reportPromptHistoryError(error: unknown, generation: number): void {
    if (generation !== this.lifecycleGeneration || this.promptHistoryErrorReported) return;
    this.promptHistoryErrorReported = true;
    this.notice("warn", `could not save session prompts: ${error instanceof Error ? error.message : String(error)}`);
  }

  private beginLifecycleGeneration(): void {
    this.lifecycleGeneration += 1;
    this.generation = undefined;
    this.lastTurnResult = undefined;
    this.restoredPreviousTurn = undefined;
    this.lastMainRequestSnapshot = undefined;
    this.loopRecovery.clear();
    if (this.turn.running) this.turn.abort();
    this.compactAbort?.abort();
    this.compactAbort = undefined;
    this.compactingFlag = false;
    this.activeCompactions.clear();
    this.responder?.invalidateWake();
    this.subagentDelivery.deactivate();
    this.goal.reset();
  }

  dispose(): void {
    this.beginLifecycleGeneration();
    this.goal.dispose();
    this.prompts.detach();
    this.namer.reset();
    this.subagentDelivery.dispose();
    this.subagentsValue.dispose();
    this.releaseSessionResources();
    this.turnEndListeners.clear();
    this.stateListeners.clear();
    this.lateWork.dispose();
    this.disposables.dispose();
  }

  private notifyState(): void {
    for (const listener of this.stateListeners) listener();
  }

  private observeEmit(event: AnyAppEvent): void {
    if (event.type === "tool-result" && event.sessionId === this.sessionIdValue &&
        this.activeTurnGeneration === this.lifecycleGeneration) {
      this.changeLedger.record(`${event.turnId}:${event.payload.toolCallId}`, event.payload.fileChanges);
    }
    if (event.type === "turn-started") {
      this.goal.noteTurnStarted();
      this.turnTokenBaseline = this.usageLedger.report().totals.totalTokens;
    } else if (event.type === "tool-call") this.goal.noteToolCall();
    if (event.type === "compaction-started") {
      this.activeCompactions.add(event.payload.compactionId);
      this.notifyState();
    } else if (
      event.type === "compaction-completed" ||
      event.type === "compaction-failed"
    ) {
      if (this.activeCompactions.delete(event.payload.compactionId)) {
        this.notifyState();
      }
    } else if (
      event.type === "turn-ended" ||
      event.type === "turn-aborted" ||
      event.type === "turn-error"
    ) {
      if (this.activeCompactions.size > 0) {
        this.activeCompactions.clear();
        this.notifyState();
      }
      this.deps.emit(this.withTurnTokens(event));
      return;
    }
    this.deps.emit(event);
  }

  private withTurnTokens<E extends TypedAppEvent<"turn-ended" | "turn-aborted" | "turn-error">>(event: E): E {
    const baseline = this.turnTokenBaseline;
    this.turnTokenBaseline = undefined;
    if (baseline === undefined || event.payload.tokens !== undefined) return event;
    const tokens = Math.max(0, this.usageLedger.report().totals.totalTokens - baseline);
    return tokens > 0 ? { ...event, payload: { ...event.payload, tokens } } : event;
  }
}

import type { McpRuntime, McpTurnLease } from "../mcp/runtime.js";
import type { QuestionPort } from "../app/ports/question-port.js";
import { hasMcpMentionSyntax } from "../mcp/mentions.js";
import { reaMentionContext } from "../rea/runtime.js";
import { hasReaMention } from "../rea/workflow.js";
import type {
  ChatMessage,
  ChatImage,
  Mode,
  ProviderId,
  ReasoningPreference,
  SuccessfulRequestSnapshot,
  ToolCall,
  CompletionResult,
  ToolResult,
} from "../types.js";
import {
  effectiveContextWindowTokens,
  providerInputTokenBudget,
} from "../llm/context-windows.js";
import { contextAttemptFromOperationUsage } from "../llm/context-snapshot.js";
import { fetchInlineBudget } from "./tool-output-formatting.js";
import { claimDiscardedAttemptUsage } from "../llm/operation-usage.js";
import { createStreamRecoveryState } from "./stream-recovery.js";
import type { TurnEventPort, TurnOutputState } from "./turn/contracts.js";
import { createTurnFinisher } from "./turn/finalizer.js";
import { createTurnEvidenceFlags } from "./turn/evidence-flags.js";
import { createWireOccurrenceLedger } from "./turn/loop/wire-occurrences.js";
import { createPromptMutex, readSalvagedWriteReceipt, salvagedWriteCall } from "./turn/tool-call-preparation.js";
import { createTurnEventEmitter } from "./turn/event-emitter.js";
import {
  createProbeStateKey,
  createTurnStateMachine,
} from "./turn/setup/turn-state-machine.js";
import { ResponderClaimLedger } from "./turn/responder-claims.js";
import { buildSystemSections } from "./turn/system-sections.js";
import { orchestrationContext } from "./subagents/tools.js";
import { resolveSubagentStrategy } from "./subagents/strategy.js";
import { isHackerOrchestrationActive } from "./subagents/hacker-types.js";
import { createToolRouting, shouldUseCompactSystemPrompt } from "./turn/tool-routing.js";
import { DEFAULT_IDENTITY, identityMode, type Identity } from "../identity.js";
import { runSingleTool } from "./turn/tool-execution/single-tool.js";
import { runTurnRounds } from "./turn/loop/run-rounds.js";
import type { TurnLoopDeps } from "./turn/loop/deps.js";
import type { SteerInbox } from "./turn/steering.js";
import type { SingleToolDeps } from "./turn/tool-execution/deps.js";
import { createToolExecutionState } from "./turn/tool-execution/state.js";
import { createTurnLoopState } from "./turn/loop/state.js";
import {
  isPromptMeasurementSpike,
  projectMeasuredTokens,
  providerContextMeasurement,
} from "./turn/provider-measurement.js";
import { requestTokenCalibration } from "../llm/token-estimate-calibration.js";
import { classifyTurnPrompt } from "./turn/setup/prompt-classification.js";
import { setUpResponderWake } from "./turn/setup/responder-wake.js";
import { composeTurnMessages } from "./turn/setup/turn-messages.js";
import { buildMcpAgentToolPorts } from "./turn/setup/mcp-agent-ports.js";
import { createMcpTurnContext } from "./turn/setup/mcp-context.js";
import { openTurnBudget } from "./turn/setup/turn-budget.js";
import { buildSessionStateRefresher } from "./turn/setup/session-state.js";
import { rehydrateEvidenceFlagsFromPlan } from "./turn/setup/evidence-rehydration.js";
import { setUpTaskGate } from "./turn/setup/task-gate-setup.js";
import { createTurnCounters } from "./turn/turn-counters.js";
import { createCompactionServices } from "./turn/setup/compaction-services.js";
import { collectManagerOrchestrationState } from "./turn/compaction-durable-envelope.js";
import { createTurnHistoryWriter } from "./turn/history-writer.js";
import {
  awaitsResponderWake,
  shouldYieldForDeclaredResponderDependency as declaredResponderDependencyYields,
} from "./turn/responder-dependency.js";
import {
  loadTurnInstructions,
  orientTurnWorkspace,
} from "./turn/workspace-setup.js";
import { createMcpAgentToolExecutor } from "./turn/mcp-agent-tools.js";
import { createResponderInboxRefresher } from "./turn/responder-inbox.js";
import { type ToolCallingMode } from "../llm/tool-protocol.js";
import { sanitizeDisplayText as sanitizeAssistantText } from "../ui-core/rendering/sanitize-display.js";
import {
  jobManager,
  type BackgroundJob,
  type ResponderNotification,
} from "../tools/jobs.js";
import { scratchDirFor } from "../prompts/index.js";
import { getConfig, getProviderModel, isHackerOrchestrationFeatureEnabled } from "../store/config.js";
import {
  beginSessionWorkspace,
  getActiveSessionWorkspace,
} from "../store/session-workspace.js";
import { auditLog } from "../store/logs.js";
import { loadProjectContext } from "../store/project.js";
import { withSessionAffinity } from "../llm/session-affinity.js";
import { stepBudget } from "./turn/loop/request-assembly.js";
import { createPlanContextTracker } from "./plan/context-delta.js";
import { supersedeStaleDraft } from "./plan/stale-draft.js";
import { getReliabilityPolicy } from "./reliability-policy.js";
import {
  upsertActiveSkillsMessage,
  upsertAgentInstructionsMessage,
  upsertSubagentIndexMessage,
} from "./injected-blocks.js";
import { loadSubagentIndexBlock } from "./subagents/orchestration-store.js";
import { getSkillIndex } from "../skills/registry.js";
import { requestsBrowserOperation } from "../skills/browser.js";
import { ensureProviderConfigured } from "../commands/providers.js";
import { safeCwd } from "../os/cwd.js";
import { WorkLedger } from "./durable-envelope.js";
import { LoopGuard } from "./loop-guard.js";
import { CompactionAttemptLedger } from "./compaction-attempt.js";
import { identityHistory } from "./turn/identity-history.js";
import { loadSessionPlan } from "./session-plan.js";
import {
  mutatePlan,
  type SessionPlan,
} from "../store/plan.js";
import type { AgentEvent } from "./events.js";
import { type SalvagedWrite, buildTurnHistory } from "./tool-call-parser.js";
import {
  createSessionPolicy,
  isPlanApprovedByStatus,
  isAbortError,
  shouldEnableImageOcr,
  type SessionPolicy,
} from "./session-policy.js";
import { resetSecurityReminderState } from "./security-reminders.js";
import { isCompactionMemoryMessage } from "./compaction/memory-sections.js";
import { hasSupermanInMemory, loadSupermanSkillContextBlock } from "../skills/superman-auto.js";
import { codingSessionFromContext } from "./progress-pause-policy.js";
import { userAskedForFeatureApp } from "./task-evidence.js";
import type { PreviousTurnSignal } from "./continue-orient.js";
import { detectPackageManager } from "./workspace-orient.js";
import { EngagementPolicyEngine } from "../safety/engagement-policy.js";
import { getActiveProjectRoot } from "./project-root.js";
import {
  stdioConfirmPort,
  type ConfirmPort,
} from "./confirm-port.js";
import { createGovernorState } from "./evidence-governor.js";

export * from "./tool-call-parser.js";
export {
  createSessionPolicy,
  isPreApprovalAllowedTool,
  isPlanApprovedByStatus,
  planHasOpenWork,
  shouldEnableImageOcr,
  type SessionPolicy,
} from "./session-policy.js";
export { type ConfirmPort } from "./confirm-port.js";

export function shouldYieldForDeclaredResponderDependency(
  plan: SessionPlan | undefined,
  runningJobs: readonly BackgroundJob[],
  notifications: readonly ResponderNotification[],
  currentNotificationId?: string | undefined,
): boolean {
  return declaredResponderDependencyYields(
    plan,
    runningJobs,
    notifications,
    currentNotificationId,
  );
}

export interface AgentRunOptions {
  thinking?: ReasoningPreference | undefined;
  mcp?: McpRuntime | undefined;
  provider?: ProviderId | undefined;
  model?: string | undefined;
  history?: ChatMessage[] | undefined;
  autoConfirm?: boolean | undefined;
  maxSteps?: number | undefined;
  toolCalling?: ToolCallingMode | undefined;
  signal?: AbortSignal | undefined;
  images?: ChatImage[] | undefined;
  visionProven?: boolean | undefined;
  onToolStart?: ((call: ToolCall) => void) | undefined;
  onToolResult?: ((call: ToolCall, result: ToolResult) => void) | undefined;
  onEvent?: ((event: AgentEvent) => void) | undefined;
  onMessages?: ((messages: ChatMessage[]) => void) | undefined;
  onSuccessfulRequest?:
    ((snapshot: SuccessfulRequestSnapshot) => void) | undefined;
  onRequestSnapshotInvalidated?: (() => void) | undefined;
  previousSuccessfulRequest?: SuccessfulRequestSnapshot | undefined;
  providerReportedContextTokens?: number | undefined;
  onOutcome?:
    ((outcome: import("./turn-outcome.js").TurnOutcome) => void) | undefined;
  confirm?: ConfirmPort | undefined;
  requestSecret?: import("../app/ports/secret-port.js").SecretPort["request"] | undefined;
  askUser?: QuestionPort["ask"] | undefined;
  session?: SessionPolicy | undefined;
  mode?: Mode | undefined;
  identity?: import("../identity.js").Identity | undefined;
  displayPrompt?: string | null | undefined;
  previousTurn?: PreviousTurnSignal | undefined;
  steering?: SteerInbox | undefined;
  contextLimitTokens?: number | undefined;
  getContextLimitTokens?: (
    provider: ProviderId | undefined,
    model: string | undefined,
  ) => number | undefined;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error("Aborted"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function turnOutput(options: AgentRunOptions) {
  const emit: TurnEventPort["emit"] = event => options.onEvent?.(event);
  const outputState: TurnOutputState = { visibleCommitted: false };
  const writers = createTurnEventEmitter({ emit }, outputState);
  const responderClaims = new ResponderClaimLedger({
    getPendingNotifications: () => jobManager.getPendingNotifications(),
    releaseClaim: id => jobManager.releaseResponderNotificationClaim(id),
    settleClaim: id => {
      if (jobManager.markAnalyzed(id)) jobManager.acknowledge(id);
    },
  });
  const state = { messages: new Array<ChatMessage>(), diagnostics: true };
  const liveMessages = () => state.messages;
  const finishTurn = createTurnFinisher({
    settleResponderClaims: () => responderClaims.settleDelivered(),
    releaseResponderClaims: () => responderClaims.release(),
    liveMessages,
    diagnostics: () => state.diagnostics,
    writeAssistantMessage: writers.writeAssistantMessage,
    emitEmptyAssistantMessage: () => emit({ type: "assistant-message", text: "" }),
    emitTurnEnd: ({ outcome, finalAnswer, steps, turnEnd }) => emit({ type: "turn-end", outcome, finalAnswer, steps, ...(turnEnd ? { turnEnd } : {}) }),
    onMessages: options.onMessages,
    onOutcome: options.onOutcome,
  });
  return { state, emit, outputState, writers, responderClaims, finishTurn, liveMessages };
}

type TurnOutput = ReturnType<typeof turnOutput>;

async function prepareMcp(prompt: string, options: AgentRunOptions) {
  const { mcp, signal } = options;
  const mentioned = hasMcpMentionSyntax(prompt);
  if (mcp && (mcp.getState().selection.mode !== "off" || mentioned)) await mcp.ensureReady();
  if (mentioned) mcp?.commitMentionSelection(prompt);
  const reaContext = mcp && hasReaMention(prompt)
    ? await reaMentionContext(mcp, signal ? { signal } : {})
    : undefined;
  return { reaContext, lease: mcp?.beginTurn() };
}

function turnRouting(
  options: AgentRunOptions, mode: Mode, session: SessionPolicy, loop: TurnLoopDeps["loop"], toolCalling: ToolCallingMode | undefined,
) {
  const currentContextLimitTokens = () => options.getContextLimitTokens
    ? options.getContextLimitTokens(loop.provider, loop.model)
    : options.contextLimitTokens;
  const inputTokenBudget = providerInputTokenBudget(loop.provider, loop.model);
  const effectiveLimit = effectiveContextWindowTokens(loop.provider, loop.model, currentContextLimitTokens());
  const useCompactSystemPrompt = shouldUseCompactSystemPrompt(inputTokenBudget, effectiveLimit);
  const routing = createToolRouting({
    mode, identity: options.identity ?? session.identity,
    mcpPresent: Boolean(options.mcp), subagents: session.subagents?.enabled ?? false,
    toolCalling, useCompactSystemPrompt: () => useCompactSystemPrompt,
    compactPromptModes: session.compactPromptModes ??= new Map(),
  });
  const { resolveNativeTools } = routing;
  let route = resolveNativeTools(loop.provider, loop.model);
  const setDialect: TurnLoopDeps["setDialect"] = (dialect, native) => { route = { dialect, native }; };
  const selectToolDefs = (native: boolean, compact: boolean) =>
    routing.selectToolDefs(native, compact, loop.provider, loop.model);
  const composeCurrentSystemPrompt = (native: boolean) =>
    routing.buildStableSystemContent(native, loop.provider, loop.model);
  const measureRequestTokens = (tokens: number) => loop.providerMeasurement
    ? projectMeasuredTokens(loop.providerMeasurement, tokens) : undefined;
  return {
    inputTokenBudget, effectiveLimit,
    executionRulesInSystem: routing.stableSystemIncludesExecutionRules(loop.provider, loop.model),
    dialect: () => route.dialect, nativeToolsActive: () => route.native, setDialect,
    selectToolDefs, composeCurrentSystemPrompt, resolveNativeTools, useCompactSystemPrompt,
    currentContextLimitTokens, measureRequestTokens,
  };
}

async function configureSession(options: AgentRunOptions, config: ReturnType<typeof getConfig>) {
  const provider = options.provider ?? config.defaultProvider;
  const loop = createTurnLoopState({
    provider, model: options.model ?? getProviderModel(provider), previousSuccessfulRequest: options.previousSuccessfulRequest,
  });
  const session = options.session ?? createSessionPolicy();
  const identity = options.identity ?? session.identity ?? DEFAULT_IDENTITY;
  const mode = identityMode(identity, options.mode);
  session.identity = identity;
  if (identity === "hacker") session.planApproved.value = false;
  await ensureProviderConfigured(loop.provider);
  const route = turnRouting(options, mode, session, loop, options.toolCalling ?? config.toolCalling);
  return { mode, identity, loop, session, route, thinking: options.thinking ?? config.thinking, maxSteps: options.maxSteps ?? 70 };
}

async function prepareTurn(prompt: string, options: AgentRunOptions, output: TurnOutput, config: ReturnType<typeof getConfig>) {
  const projectContext = await loadProjectContext();
  const root = getActiveProjectRoot();
  const skillIndex = await getSkillIndex({ cwd: safeCwd(), ...(root ? { projectRoot: root } : {}) });
  const classification = classifyTurnPrompt(prompt, options.history);
  output.state.diagnostics = !classification.suppressDiagnostics;
  const configured = await configureSession(options, config);
  const { session, mode, identity } = configured;
  if (identity === "developer" && classification.pentestLikeTurn) {
    output.writers.writeNotice("info", "This looks like security work — switch to the Hacker identity with /hacker for the offensive toolset.");
  }
  const effectiveClassification = identity === "hacker"
    ? classification
    : { ...classification, pentestLikeTurn: false, narrowNmapOperation: false };
  if (!getActiveSessionWorkspace()) beginSessionWorkspace();
  const activePlan = await supersedeStaleDraft(session.sessionId, mode, await loadSessionPlan(session), output.writers.writeNotice);
  const toolState = createToolExecutionState(activePlan, createGovernorState());
  if (activePlan && isPlanApprovedByStatus(activePlan.status)) session.planApproved.value = true;
  output.state.diagnostics &&= session.planApproved.value;
  const workspace = orientTurnWorkspace({ prompt, plan: activePlan, cwd: safeCwd() });
  const skillsAvailable = skillIndex.skills.length > 0;
  const instructions = await loadTurnInstructions({
    prompt, scanInput: workspace.instructionScanInput,
    scaffoldInstructionFiles: !classification.idleOrSocialPrompt && !classification.informationalQuery,
    browserOperation: requestsBrowserOperation(prompt, mode, classification.informationalQuery),
    skillNames: skillIndex.names,
    notify: output.writers.writeNotice,
  });
  const { sessionId } = session;
  return {
    ...configured, prompt, options, output, classification: effectiveClassification, config, workspace,
    projectContext, skillIndex, skillsAvailable, activePlan, toolState, instructions,
    isPlanMode: mode === "plan", loopGuard: new LoopGuard(), workLedger: new WorkLedger(),
    runningJobs: () => jobManager.getRunningJobs(sessionId),
    recentJobs: () => jobManager.getRecentJobs(12, sessionId),
    pendingNotifications: () => jobManager.getPendingNotifications(sessionId),
  };
}

type Turn = Awaited<ReturnType<typeof prepareTurn>>;

function isOrchestrationActiveForTurn(turn: Turn, orchestrating: boolean): boolean {
  return isHackerOrchestrationActive({
    identity: turn.identity,
    mode: turn.mode,
    isPlanMode: turn.isPlanMode,
    orchestrationEnabled: orchestrating,
    featureEnabled: isHackerOrchestrationFeatureEnabled(turn.config),
  });
}

function orchestrationSection(turn: Turn, orchestrating: boolean, orchestrationActive: boolean): string {
  const { session, loop } = turn;
  const strategy = orchestrating ? resolveSubagentStrategy({ provider: loop.provider, model: loop.model }, turn.config) : undefined;
  const summary = orchestrationActive ? session.subagents?.orchestrationSummary() : undefined;
  const hacker = orchestrationActive
    ? {
        live: summary?.liveChildren ?? 0, capacity: session.subagents?.capacity ?? 0,
        ...(summary ? { phase: summary.phase, activeReview: summary.activeReviewKey ? 1 : 0, queued: summary.queuedReviews, pendingPartitions: summary.pendingPartitions, freeTesterSlots: summary.freeTesterSlots } : {}),
      }
    : undefined;
  return orchestrationContext(orchestrating, strategy, session.subagents?.capacity, hacker);
}

async function composeConversation(turn: Turn, reaContext: string | undefined) {
  const { prompt, mode, options, activePlan, session, instructions, route } = turn;
  const nativeToolsActive = route.nativeToolsActive();
  const mcp = createMcpTurnContext(options.mcp, mode, nativeToolsActive, prompt, route.effectiveLimit);
  const orchestrating = session.subagents?.enabled ?? false;
  const orchestrationActive = isOrchestrationActiveForTurn(turn, orchestrating);
  const { sections, pentestSession } = await buildSystemSections({
    ...turn.classification, prompt, mode, identity: turn.identity, plan: activePlan, isPlanMode: turn.isPlanMode,
    orchestrationActive,
    history: options.history, previousTurn: options.previousTurn, sessionId: session.sessionId, noHistory: session.noHistory,
    projectContext: turn.projectContext, destinationHint: turn.workspace.destinationHint, workIntent: turn.workspace.workIntent,
    executionRulesInSystem: route.executionRulesInSystem, inputTokenBudget: route.inputTokenBudget,
    skillsAvailable: turn.skillsAvailable, skillIndex: turn.skillIndex, selectedSkillNames: instructions.selectedSkillNames,
    getMcpContext: mcp.getMcpContext, getProjectRoot: getActiveProjectRoot,
    getRunningJobs: turn.runningJobs, getRecentJobs: turn.recentJobs,
  });
  sections.push(orchestrationSection(turn, orchestrating, orchestrationActive));
  if (reaContext) sections.push(reaContext);
  const planContextTracker = turn.identity === "developer" && getReliabilityPolicy().planDeltas
    ? (session.planContextTracker ??= createPlanContextTracker(turn.identity)) : undefined;
  let block = instructions.block;
  const needsSupermanAttach =
    turn.identity === "hacker" &&
    Boolean(options.history?.some(isCompactionMemoryMessage)) &&
    !hasSupermanInMemory(options.history ?? []);
  const supermanSkillBlock = needsSupermanAttach
    ? await loadSupermanSkillContextBlock(turn.workspace.instructionScanInput)
    : undefined;
  const readSubagentIndex = () => loadSubagentIndexBlock([
    getActiveProjectRoot(), safeCwd(), ...(session.subagents?.knownIndexDirs() ?? []),
  ]);
  const subagentIndexBlock = readSubagentIndex();
  const { messages, restoreRequestContext } = composeTurnMessages({
    prompt, displayPrompt: options.displayPrompt, images: options.images, history: options.history,
    mode, identity: turn.identity, systemSections: sections, selectedSkillNames: instructions.selectedSkillNames, nativeToolsActive,
    inputTokenBudget: route.inputTokenBudget, stableSystemContent: route.composeCurrentSystemPrompt,
    instructionsBlock: block, subagentIndexBlock, skillsBlock: instructions.skillsBlock,
    ...(supermanSkillBlock ? { supermanSkillBlock } : {}),
    plan: activePlan,
    planApproved: session.planApproved.value, planContextTracker,
  });
  turn.output.state.messages = messages;
  const refreshInjectedBlocks = (target: ChatMessage[]): void => {
    mcp.refresh(target);
    upsertAgentInstructionsMessage(target, block);
    upsertSubagentIndexMessage(target, readSubagentIndex());
    upsertActiveSkillsMessage(target, instructions.skillsBlock);
  };
  return {
    messages, restoreRequestContext, refreshInjectedBlocks, pentestSession, planContextTracker,
    instructionsBlock: () => block,
    subagentIndexBlock: readSubagentIndex,
    refreshAgentInstructions: async () => { block = await instructions.refresh(); },
  };
}

type Conversation = Awaited<ReturnType<typeof composeConversation>>;

function turnResponders(turn: Turn, messages: ChatMessage[]) {
  const { session, output, pendingNotifications, runningJobs } = turn;
  const wake = setUpResponderWake({
    prompt: turn.prompt, displayPrompt: turn.options.displayPrompt, pendingNotifications: pendingNotifications(),
  });
  if (wake.claimedNotificationId) output.responderClaims.add(wake.claimedNotificationId, "wake");
  const getResponderLeaseId = () => jobManager.getResponderLeaseId(session.sessionId);
  const refreshResponderInbox = createResponderInboxRefresher({
    messages, wake: wake.wake, claims: output.responderClaims, getRunningJobs: runningJobs,
    getPendingNotifications: pendingNotifications, getResponderLeaseId,
    claimNextNotification: leaseId => jobManager.claimNextResponderNotification(session.sessionId, leaseId),
  });
  return {
    refreshResponderInbox, awaitingResponderWake: () => awaitsResponderWake(runningJobs(), getResponderLeaseId() !== undefined),
    responderWakeTurn: wake.wakeTurn, responderWakeNotificationId: wake.notificationId,
    responderWakeJobId: wake.jobId, responderWakeResultRevision: wake.resultRevision, matchesWakeRevision: wake.matchesRevision,
  };
}

async function turnProgress(turn: Turn, conversation: Conversation) {
  const { activePlan, session, prompt, options, classification, loopGuard } = turn;
  const { buildLikeTurn, pentestLikeTurn, informationalQuery, idleOrSocialPrompt } = classification;
  const evidenceFlags = createTurnEvidenceFlags();
  rehydrateEvidenceFlagsFromPlan(evidenceFlags, activePlan);
  const featureAppAsk = userAskedForFeatureApp(prompt);
  const refreshSessionState = buildSessionStateRefresher({
    messages: conversation.messages, prompt, refreshInjectedBlocks: conversation.refreshInjectedBlocks,
    suppressed: idleOrSocialPrompt || informationalQuery, requiresState: buildLikeTurn || pentestLikeTurn,
    featureAppAsk, pentestSession: conversation.pentestSession, evidenceFlags,
    activePlan: () => activePlan, planContextTracker: conversation.planContextTracker,
    planApproved: () => session.planApproved.value, runningJobs: turn.runningJobs, projectRoot: getActiveProjectRoot,
    identity: turn.identity,
  });
  refreshSessionState(activePlan);
  turn.loop.codingSession = codingSessionFromContext({ buildLike: buildLikeTurn, planKind: activePlan?.kind });
  const { outcomeState, maxIterations } = await openTurnBudget({
    prompt, sessionId: session.sessionId, plan: activePlan, history: options.history, maxSteps: turn.maxSteps,
    buildLike: buildLikeTurn, pentestLike: pentestLikeTurn, identity: turn.identity,
    restoreCompletedOperations: operations => loopGuard.restoreCompletedOperations(operations ?? []),
  });
  return { evidenceFlags, featureAppAsk, refreshSessionState, outcomeState, maxIterations };
}

type Progress = Awaited<ReturnType<typeof turnProgress>>;

function compactionEvents({ emit, writers }: TurnOutput) {
  return {
    writeDelta: writers.writeCompactionDelta, writeStarted: writers.writeCompactionStarted,
    writeFailed: writers.writeCompactionFailed, writeCompleted: writers.writeCompactionCompleted,
    notify: writers.writeNotice,
    onUsage: (completion: CompletionResult) => {
      for (const discarded of claimDiscardedAttemptUsage(completion.operationUsage)) {
        emit({ type: "token-usage", ...discarded, auxiliary: true });
      }
      if (!completion.usage) return;
      const attempt = contextAttemptFromOperationUsage(completion.operationUsage);
      emit({
        type: "token-usage", usage: completion.usage, provider: completion.provider, model: completion.model,
        ...(completion.api ? { api: completion.api } : {}), ...(attempt.kind === "generation" ? { attempt } : {}),
      });
    },
  };
}

function turnCompaction(turn: Turn, conversation: Conversation, progress: Progress) {
  const { loop, options, session, route, thinking } = turn;
  const { messages } = conversation;
  const { selectToolDefs, nativeToolsActive, useCompactSystemPrompt, currentContextLimitTokens } = route;
  const readPlan = () => loadSessionPlan(session);
  const services = createCompactionServices({
    ...compactionEvents(turn.output),
    identity: turn.identity,
    skillScanInput: turn.workspace.instructionScanInput,
    messages, provider: () => loop.provider, model: () => loop.model, dialect: route.dialect,
    signal: options.signal, keepRecent: 2, sessionId: session.sessionId,
    outcome: progress.outcomeState, ledger: turn.workLedger, attempts: new CompactionAttemptLedger(),
    executionState: {}, contextLimitTokens: currentContextLimitTokens,
    selectTools: () => selectToolDefs(nativeToolsActive(), useCompactSystemPrompt),
    selectToolsForResolvedDialect: () => {
      const { native } = route.resolveNativeTools(loop.provider, loop.model);
      return selectToolDefs(native, useCompactSystemPrompt);
    },
    loadPlan: readPlan, loadPlanStrict: readPlan, projectRoot: getActiveProjectRoot, detectPackageManager,
    pendingNotifications: turn.pendingNotifications, runningJobs: turn.runningJobs, recentJobs: turn.recentJobs,
    subagents: () => session.subagents?.list() ?? [],
    orchestration: () => collectManagerOrchestrationState(session.subagents, isOrchestrationActiveForTurn(turn, session.subagents?.enabled === true)),
    orchestrationActive: () => session.subagents?.enabled === true,
    requestSnapshot: () => loop.lastSuccessfulRequestSnapshot,
    measureRequestTokens: route.measureRequestTokens, thinking: () => thinking,
    outputReserve: toolsAttached => stepBudget({
      provider: loop.provider, model: loop.model, contextLimitTokens: currentContextLimitTokens(),
      nativeToolsActive: nativeToolsActive(), thinking,
    }, loop, toolsAttached).minimumStepMaxTokens,
    clearRequestSnapshot: () => {
      loop.lastSuccessfulRequestSnapshot = undefined;
      options.onRequestSnapshotInvalidated?.();
    },
    clearProviderMeasurement: () => {
      loop.providerMeasurement = undefined;
      loop.pendingMeasurementSpike = undefined;
    },
    instructionsBlock: conversation.instructionsBlock,
    subagentIndexBlock: conversation.subagentIndexBlock,
    skillsBlock: () => turn.instructions.skillsBlock,
    planApproved: () => session.planApproved.value, resetReadOnlyGuard: () => turn.loopGuard.resetReadOnly(),
    onCompacted: afterTokens => resetSecurityReminderState(session, afterTokens),
    restoreRequestContext: conversation.restoreRequestContext,
    refreshSessionState: (plan, target) => progress.refreshSessionState(plan ?? null, target),
    setLastCompactionMsgCount: () => undefined,
    audit: (event, payload) => { void auditLog(event, payload); },
  });
  const seededEstimate = services.estimateNextRequestTokens(messages.slice(0, 1 + (options.history?.length ?? 0)));
  const seededMeasurement = providerContextMeasurement(
    options.providerReportedContextTokens,
    seededEstimate,
  );
  const seededBaseline = seededMeasurement && requestTokenCalibration(loop.provider, loop.model)
    ? providerContextMeasurement(seededEstimate, seededEstimate)
    : undefined;
  loop.providerMeasurement = seededMeasurement && seededBaseline &&
    isPromptMeasurementSpike(seededBaseline, seededMeasurement)
    ? undefined
    : seededMeasurement;
  return services;
}

function turnToolPorts(turn: Turn) {
  const { output, session, options, loopGuard } = turn;
  const { writeToolCall, writeToolOutput, emitToolResult } = output.writers;
  const alreadyPrintedIds = new Set<string>();
  const display = {
    writeToolCall, writeToolOutput, emitToolResult,
    isPrinted: (id: string) => alreadyPrintedIds.has(id),
    markPrinted: (id: string) => alreadyPrintedIds.add(id),
  };
  const wireOccurrences = createWireOccurrenceLedger({
    ...display, emitToolStart: id => output.emit({ type: "tool-start", id }),
    signature: call => loopGuard.canonicalize(call.name, call.args), changeEpoch: () => loopGuard.changeEpoch,
  });
  const promptMutex = session.promptMutex ??= createPromptMutex();
  const confirmPort = options.confirm ?? stdioConfirmPort;
  const ports = buildMcpAgentToolPorts({
    ...display, session, loopGuard, confirmPort, promptMutex, step: () => turn.loop.step,
    askMode: turn.mode === "ask", planMode: turn.isPlanMode, signal: options.signal, autoConfirm: Boolean(options.autoConfirm),
  });
  return { alreadyPrintedIds, wireOccurrences, promptMutex, confirmPort, executeMcpAgentCall: createMcpAgentToolExecutor(ports) };
}

function toolExecution(
  turn: Turn, conversation: Conversation, progress: Progress,
  responders: ReturnType<typeof turnResponders>, compaction: ReturnType<typeof turnCompaction>,
) {
  const { loop, session, options, output, prompt, route } = turn;
  const { messages } = conversation;
  const ports = turnToolPorts(turn);
  const state = createTurnStateMachine();
  const probeStateKey = createProbeStateKey({
    getJob: id => jobManager.getJob(id), recentJobs: () => jobManager.getRecentJobs(100, session.sessionId),
  });
  const deps = {
    ...output.writers, ...ports, ...responders,
    ...setUpTaskGate({ mutatePlan: mutator => mutatePlan(session.sessionId, mutator) }),
    session, emit: output.emit, options, messages, prompt, isPlanMode: turn.isPlanMode, maxSteps: turn.maxSteps,
    provider: () => loop.provider, model: () => loop.model, step: () => loop.step,
    pentestSession: conversation.pentestSession, narrowNmapOperation: turn.classification.narrowNmapOperation,
    imageOcrEnabled: shouldEnableImageOcr(prompt, Boolean(options.images?.length), options.visionProven !== false),
    destinationHint: turn.workspace.destinationHint, workIntent: turn.workspace.workIntent, scratchDir: scratchDirFor(safeCwd()),
    loopGuard: turn.loopGuard, mcpRuntime: options.mcp, workLedger: turn.workLedger,
    engagementPolicy: session.engagementPolicy ??= new EngagementPolicyEngine(),
    responderClaims: output.responderClaims, outcomeState: progress.outcomeState,
    codingSession: () => loop.codingSession, toolState: turn.toolState, probeStateKey,
    sessionLooseWork: [], deferredPostToolMessages: [], deferredResponderLedgerNotifications: [],
    turnState: () => state.snapshot(), moveTurn: state.move,
    fetchInlineBytes: () => {
      const window = effectiveContextWindowTokens(loop.provider, loop.model, route.currentContextLimitTokens());
      const estimated = compaction.estimateNextRequestTokens(messages);
      return fetchInlineBudget(window, route.measureRequestTokens(estimated) ?? estimated, messages);
    },
  } satisfies SingleToolDeps;
  let eventId = 0;
  const nextToolEventId = () => `tool-${++eventId}`;
  const executeSingleTool: TurnLoopDeps["executeSingleTool"] = (call, id, signal) => runSingleTool(deps, call, id, signal);
  const applySalvagedWrite = async (salvaged: SalvagedWrite) => {
    const signal = options.signal ?? new AbortController().signal;
    const executed = await executeSingleTool(salvagedWriteCall(salvaged), nextToolEventId(), signal);
    return readSalvagedWriteReceipt(salvaged, executed);
  };
  return { ...deps, nextToolEventId, executeSingleTool, applySalvagedWrite };
}

async function loopDependencies(turn: Turn, mcp: Awaited<ReturnType<typeof prepareMcp>>): Promise<TurnLoopDeps> {
  const { output, options, loop, classification } = turn;
  const conversation = await composeConversation(turn, mcp.reaContext);
  const responders = turnResponders(turn, conversation.messages);
  const history = createTurnHistoryWriter({
    messages: conversation.messages, sanitizeAssistantText,
    visibleCommitted: () => output.outputState.visibleCommitted, writeAssistantMessage: output.writers.writeAssistantMessage,
  });
  const progress = await turnProgress(turn, conversation);
  const compaction = turnCompaction(turn, conversation, progress);
  return {
    ...toolExecution(turn, conversation, progress, responders, compaction),
    ...turn.route, ...classification, ...history,
    evidenceFlags: progress.evidenceFlags, featureAppAsk: progress.featureAppAsk,
    refreshSessionState: progress.refreshSessionState, maxIterations: progress.maxIterations,
    loop, identity: turn.identity, steering: options.steering, counters: createTurnCounters(), outputState: output.outputState,
    activePlan: turn.activePlan, buildLike: classification.buildLikeTurn, pentestLike: classification.pentestLikeTurn,
    thinking: turn.thinking, mcpLease: mcp.lease, recoveryState: createStreamRecoveryState(), toolResultHashes: new Map(),
    estimateNextRequestTokens: compaction.estimateNextRequestTokens, maybeAutoCompact: compaction.maybeAutoCompact,
    refreshAgentInstructions: conversation.refreshAgentInstructions, finishTurn: output.finishTurn, liveMessages: output.liveMessages,
  };
}

export async function runAgentTurn(
  prompt: string,
  options: AgentRunOptions = {},
): Promise<import("./turn-outcome.js").TurnOutcome> {
  const identity = options.identity ?? options.session?.identity ?? DEFAULT_IDENTITY;
  if (options.mode && options.mode !== identityMode(identity, options.mode)) throw new Error("This identity supports agent mode only.");
  options = { ...options, history: identityHistory(options.history, identity) };
  const output = turnOutput(options);
  let lease: McpTurnLease | undefined;
  try {
    output.emit({
      type: "turn-start", prompt,
      ...(options.displayPrompt !== undefined ? { displayPrompt: options.displayPrompt } : {}),
    });
    const config = getConfig();
    const mcp = await prepareMcp(prompt, options);
    lease = mcp.lease;
    const turn = await prepareTurn(prompt, options, output, config);
    const deps = await loopDependencies(turn, mcp);
    return await withSessionAffinity(turn.session.sessionId, () =>
      runTurnRounds(deps, { delay: ms => delay(ms, options.signal) }),
    turn.identity);
  } catch (error) {
    if (isAbortError(error, options.signal)) {
      output.writers.writeAbort();
      return output.finishTurn("", 0, "aborted");
    }
    output.responderClaims.release();
    const message = error instanceof Error ? error.message : String(error);
    try {
      options.onMessages?.(buildTurnHistory(output.liveMessages(), `Error: ${message}`));
    } catch {
    }
    output.emit({ type: "turn-error", message });
    throw error;
  } finally {
    lease?.release();
  }
}

export async function runAgentLoop(
  prompt: string,
  options: AgentRunOptions = {},
): Promise<string> {
  return (await runAgentTurn(prompt, options)).answer;
}

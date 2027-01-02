import type { ToolCall, ToolResult } from "../../../types.js";
import type { SingleToolResult } from "../contracts.js";
import type { SingleToolDeps } from "./deps.js";
import { isCanonicalToolName } from "../../../mcp/names.js";
import { safeCwd } from "../../../os/cwd.js";
import { REA_SERVER } from "../../../rea/workflow.js";
import { classifyToolCall, type RiskDecision } from "../../../safety/classifier.js";
import type { EngagementAction, PolicyLease } from "../../../safety/engagement-policy.js";
import { getConfig, isHackerOrchestrationFeatureEnabled } from "../../../store/config.js";
import { auditLog } from "../../../store/logs.js";
import { mutatePlan } from "../../../store/plan.js";
import { isScopeActive, loadScopeForSession, type EngagementScope } from "../../../store/scope.js";
import { isMcpInvocation, MCP_CONTROL_TOOL_NAMES } from "../../../tools/definitions.js";
import { jobManager } from "../../../tools/jobs.js";
import { runToolCall } from "../../../tools/registry.js";
import { stdioSecretRequester } from "../../confirm-port.js";
import { saveOutcomeState } from "../../outcomes.js";
import { handlePlanTool, removePlanContextMessage } from "../../plan-tool.js";
import { extractProjectRootFromPlan, getActiveProjectRoot, setActiveProjectRootIfValid } from "../../project-root.js";
import { outOfScopeToolMessage } from "../../scope-context.js";
import { loadSessionPlan } from "../../session-plan.js";
import { isAbortError } from "../../session-policy.js";
import { isHackerOrchestrationActive } from "../../subagents/hacker-types.js";
import { isSubagentTool, runSubagentTool, sharedTreeEnv, sharedTreeGitRefusal, subagentWriteOwner, withMainVerificationLane } from "../../subagents/tools.js";
import { TOOL_ABORT_GRACE_MS, applyDestinationCwd, isEvidenceWorkTool, toolHardBudgetMs, toolStallBudgetMs } from "../../task-evidence.js";
import { fetchesPage, formatToolContext, saveToolOutput } from "../../tool-output-formatting.js";
import { canonicalizeTurnCall } from "../loop/canonicalize-turn-call.js";
import { accountToolOutcome } from "../outcome-accounting.js";
import { linkResponderJobToPlan } from "../responder-job-linkage.js";
import { reconcileScaffoldOutcome } from "../scaffold-outcome.js";
import { decideScaffoldPreflight } from "../scaffold-preflight.js";
import { autostartPlanTask, claimAutostartTask } from "../task-autostart.js";
import { invalidToolCall } from "../tool-call-preparation.js";
import { createToolWatchdog, type ToolWatchdog } from "../tool-watchdog.js";
import { authorizeToolExecution } from "./authorization.js";
import { resolveToolDispatch, settleUnlinkedDelegation, type ToolDispatchOutcome, type ToolDispatchPorts } from "./dispatch.js";
import { recordEngagementOutcome } from "./engagement-checkpoint.js";
import { evaluateToolEngagement, type EngagementGateOutcome } from "./engagement-gate.js";
import { runToolGates } from "./gates.js";
import { LOOP_RESET_OUTPUT, evaluateLoopGuardBlock, evaluateToolGuards, readRetryReason } from "./guards.js";
import { isRunnerMetaTool, runMetaTool } from "./meta-tools.js";
import { creditToolWork, frameToolResult, reportToolFailure } from "./result-framing.js";
import { buildEngagementRunOptions, createEphemeralToolJob, type EngagementRunOptions } from "./run-setup.js";
import { superviseToolExecution } from "./supervision.js";
import { askUserQuestions } from "./user-questions.js";

type Dispatch = Extract<ToolDispatchOutcome, { kind: "dispatch" }>;

export async function runSingleTool(deps: SingleToolDeps, rawCall: ToolCall, toolEventId: string, parentSignal: AbortSignal): Promise<SingleToolResult> {
  const call = canonicalizeTurnCall(rawCall, deps.mcpRuntime);
  return new ToolExecution(deps, call, toolEventId, parentSignal).run();
}

class ToolExecution {
  constructor(
    private readonly deps: SingleToolDeps,
    private call: ToolCall,
    private readonly toolEventId: string,
    private readonly parentSignal: AbortSignal,
  ) {}

  async run(): Promise<SingleToolResult> {
    const { deps, call, toolEventId } = this;
    const mode = deps.options?.mode ?? "agent";
    const invalid = invalidToolCall(call, deps.mcpRuntime, mode);
    if (invalid) {
      deps.loopGuard.recordAttempt(deps.step(), call.name, call.args, false, invalid.result.exitCode, invalid.reason);
      deps.emitToolResult(toolEventId, invalid.result, invalid.reason);
      return { ok: false, call, result: invalid.result, contextOutput: invalid.reason, suppressedRepeat: true };
    }
    this.call = applyDestinationCwd(call, deps.destinationHint);
    const orchestrated = isHackerOrchestrationActive({
      identity: deps.session.identity ?? "developer", mode, isPlanMode: deps.isPlanMode,
      orchestrationEnabled: deps.session.subagents?.enabled === true, featureEnabled: isHackerOrchestrationFeatureEnabled(getConfig()),
    });
    const early = await this.coordinate(orchestrated) ?? this.localGuards() ?? this.checkRepeat();
    if (early) return early;
    return this.route(orchestrated);
  }

  private showCall(call: ToolCall): void {
    const { deps, toolEventId } = this;
    if (deps.alreadyPrintedIds.has(toolEventId)) return;
    deps.writeToolCall(toolEventId, call);
    deps.alreadyPrintedIds.add(toolEventId);
  }

  private synthetic(result: ToolResult): SingleToolResult {
    const { deps, call, toolEventId } = this;
    this.showCall(call);
    deps.emit({ type: "tool-start", id: toolEventId });
    const output = result.output.endsWith("\n") ? result.output : `${result.output}\n`;
    deps.writeToolOutput(toolEventId, output);
    deps.emitToolResult(toolEventId, result, result.output);
    return { ok: result.ok, call, result, contextOutput: result.output };
  }

  private reject(reason: string): SingleToolResult {
    const result = { ok: false, output: reason, exitCode: 1 };
    this.deps.emitToolResult(this.toolEventId, result, reason);
    return { ok: false, call: this.call, result, contextOutput: reason };
  }

  private blocked(reason: string): SingleToolResult {
    this.deps.writeToolBlocked(this.toolEventId, this.call.name, reason);
    return this.reject(reason);
  }

  private checkOwnership(): SingleToolResult | undefined {
    const { subagents } = this.deps.session;
    const gitRefusal = sharedTreeGitRefusal(subagents, this.call);
    if (gitRefusal) return this.blocked(gitRefusal);
    const owner = subagentWriteOwner(subagents, this.call);
    if (!owner) return undefined;
    const kind = owner.role ?? "implementation";
    return this.blocked(`Blocked: ${this.call.name} targets files owned by running ${kind} subagent "${owner.title}" (${owner.id}). Leave its scope alone until it settles; wait for its result or stop it if the assignment is no longer needed.`);
  }

  private async coordinate(orchestrated: boolean): Promise<SingleToolResult | undefined> {
    const { deps, call, parentSignal } = this;
    if (isSubagentTool(call.name)) {
      const result = await runSubagentTool(call, {
        manager: deps.session.subagents, provider: deps.provider(), model: deps.model(), cwd: getActiveProjectRoot() ?? safeCwd(),
        mode: deps.options?.mode ?? "agent", steering: deps.options?.steering, hackerOrchestration: orchestrated,
      }, parentSignal);
      return this.synthetic(result);
    }
    return this.checkOwnership();
  }

  private localGuards(): SingleToolResult | undefined {
    const { deps, call } = this;
    if (deps.options.mode === "ask" && isMcpInvocation(call.name) && deps.mcpRuntime?.getTool(call.name)?.readOnly !== true) {
      const output = `Ask mode permits only active read-only MCP tools. ${call.name} did not run. Switch to agent mode for mutations.`;
      return this.synthetic({ ok: false, output, exitCode: 1 });
    }
    if (call.name === "image.ocr" && !deps.imageOcrEnabled) {
      deps.writeNotice("info", "skipped OCR because the original image is attached to the vision model");
      const output = "The original image is attached to this message and you can inspect it directly. Do not call image.ocr or infer text from OCR. Answer the user's question from the actual image pixels now.";
      return { ok: true, call, result: { ok: true, output }, contextOutput: output };
    }
    const guard = evaluateToolGuards({
      call, narrowNmapOperation: deps.narrowNmapOperation, narrowNmapDispatched: deps.toolState.narrowNmapDispatchCount,
    });
    if (guard.kind === "reject") return this.reject(guard.reason);
    if (guard.consumesNarrowNmapScan) deps.toolState.narrowNmapDispatchCount += 1;
    return undefined;
  }

  private checkRepeat(): SingleToolResult | undefined {
    const { deps, call } = this;
    const retryReason = readRetryReason(call.args);
    const stateKey = deps.probeStateKey(call);
    const verdict = deps.loopGuard.shouldBlock(call.name, call.args, {
      dependenciesChanged: deps.toolState.retryDependenciesChanged, environmentChanged: deps.toolState.retryEnvironmentChanged,
      ...(stateKey ? { stateKey } : {}), ...(retryReason ? { retryReason } : {}),
    });
    const decision = evaluateLoopGuardBlock(call, {
      verdict, priorObservation: verdict.kind === "unchanged-success" ? deps.loopGuard.getPriorObservation(call.name, call.args) : undefined,
    });
    if (decision.kind === "reuse") {
      const receipt = this.synthetic({ ok: true, output: decision.reason, exitCode: 0 });
      return { ...receipt, suppressedRepeat: true };
    }
    if (decision.kind === "warn-reject") {
      deps.writeNotice("warn", decision.reason);
      return this.reject(decision.reason);
    }
    if (call.name !== "loop.reset") return undefined;
    deps.loopGuard.resetAllSequenceCounts();
    const receipt = this.synthetic({ ok: true, output: LOOP_RESET_OUTPUT, exitCode: 0 });
    deps.loopGuard.recordAttempt(deps.step(), call.name, call.args, true, 0, LOOP_RESET_OUTPUT);
    return receipt;
  }

  private async route(orchestrated: boolean): Promise<SingleToolResult> {
    const { deps, call, toolEventId } = this;
    const control = await this.runControl(orchestrated);
    if (control) return control;
    const scope = await loadScopeForSession(deps.session.sessionId);
    const decision = deps.mcpRuntime?.classify(call.name) ?? classifyToolCall(call, { scope });
    await auditLog("tool.classified", { call, decision, scope: isScopeActive(scope) ? (scope.name ?? "(unnamed)") : "(none)" });
    const gate = await runToolGates({
      isPlanMode: deps.isPlanMode, planApproved: () => deps.session.planApproved.value, identity: deps.session.identity,
      scratchDir: deps.scratchDir, mcpSafe: gated => deps.mcpRuntime?.classify(gated.name)?.level === "safe",
      loadPlan: () => loadSessionPlan(deps.session), notify: deps.writeNotice, showCall: shown => this.showCall(shown),
      emitToolResult: (result, output) => deps.emitToolResult(toolEventId, result, output),
      writeToolOutput: chunk => deps.writeToolOutput(toolEventId, chunk),
    }, call, decision.level);
    if (gate.kind === "stop") return gate.result;
    if (deps.session.planApproved.value) await this.autostartTask();
    const skipped = await this.scaffoldPreflight();
    return skipped ?? this.authorize(decision, scope);
  }

  private async runControl(orchestrationActive: boolean): Promise<SingleToolResult | undefined> {
    const { deps, call, toolEventId, parentSignal } = this;
    if (deps.mcpRuntime && MCP_CONTROL_TOOL_NAMES.has(call.name)) return deps.executeMcpAgentCall(deps.mcpRuntime, call, toolEventId);
    if (!isRunnerMetaTool(call.name)) return undefined;
    const { session, toolState, options } = deps;
    const outcome = await runMetaTool({
      wake: {
        wakeTurn: deps.responderWakeTurn, notificationId: deps.responderWakeNotificationId,
        jobId: deps.responderWakeJobId, resultRevision: deps.responderWakeResultRevision,
      },
      pendingNotifications: () => jobManager.getPendingNotifications(session.sessionId),
      matchesWakeRevision: deps.matchesWakeRevision, isClaimed: id => deps.responderClaims.has(id),
      unreadResponderIds: () => deps.responderClaims.ids(), isPlanMode: deps.isPlanMode, identity: session.identity,
      sessionId: session.sessionId, noHistory: session.noHistory, mode: options.mode, orchestrationActive,
      orchestrationSummary: () => session.subagents?.orchestrationSummary(),
      onOrchestratedTurnEnd: reason => session.subagents?.recordTurnEnd(reason),
      markRead: id => jobManager.markRead(id, session.sessionId), releaseClaim: id => deps.responderClaims.delete(id),
      queueResponderLedger: notification => deps.deferredResponderLedgerNotifications.push(notification),
      handlePlanTool: async planCall => {
        const result = await handlePlanTool(planCall, session, {
          loopGuard: deps.loopGuard, step: deps.step(), autoApprove: !deps.isPlanMode,
          taskWork: { ledger: toolState.taskWorkLedger, looseWork: deps.sessionLooseWork }, qualityGate: !toolState.planDraftRejected,
        });
        if (result.qualityRejected) toolState.planDraftRejected = true;
        return result;
      },
      askUser: question => askUserQuestions({
        ask: options.askUser, identity: session.identity, signal: parentSignal, acquirePrompt: deps.promptMutex.acquire,
      }, question),
      recordAttempt: (attempt, ok) => deps.loopGuard.recordAttempt(deps.step(), attempt.name, attempt.args, ok, 0),
      showCall: shown => this.showCall(shown), notify: deps.writeNotice,
      emitToolResult: (result, output) => deps.emitToolResult(toolEventId, result, output),
      writeToolOutput: chunk => deps.writeToolOutput(toolEventId, chunk), renderPlan: deps.writePlanUpdate,
      adoptProjectRoot: plan => {
        const root = extractProjectRootFromPlan(plan);
        if (root) setActiveProjectRootIfValid(root);
      },
      setPendingSessionStatePlan: plan => { toolState.pendingSessionStatePlan = plan; },
      clearPlanContext: () => {
        toolState.taskWorkLedger = null;
        removePlanContextMessage(deps.messages);
        deps.emit({ type: "plan-cleared", sessionId: session.sessionId });
      },
      setTaskWork: ({ ledger, looseWork }) => {
        toolState.taskWorkLedger = ledger;
        if (looseWork !== deps.sessionLooseWork) deps.sessionLooseWork.splice(0, deps.sessionLooseWork.length, ...looseWork);
      },
    }, call);
    return outcome.kind === "handled" ? outcome.result : undefined;
  }

  private async autostartTask(): Promise<void> {
    const { deps, call } = this;
    const plan = await loadSessionPlan(deps.session);
    if (!plan) return;
    const started = await autostartPlanTask(plan, call, {
      openTask: async taskId => {
        const committed = await mutatePlan(deps.session.sessionId, draft => claimAutostartTask(draft, taskId));
        if (committed.ok && committed.plan) return committed.plan;
        if (committed.reason === "no-change") return undefined;
        throw new Error(`Task autostart was not durably committed (${committed.reason ?? "persist-failed"})`);
      },
      renderPlan: deps.writePlanUpdate, notify: message => deps.writeNotice("info", message),
      getLedger: () => deps.toolState.taskWorkLedger, setLedger: ledger => { deps.toolState.taskWorkLedger = ledger; },
    });
    if (started) deps.toolState.pendingSessionStatePlan = started;
  }

  private async scaffoldPreflight(): Promise<SingleToolResult | undefined> {
    const { deps, call, toolEventId } = this;
    const preflight = decideScaffoldPreflight(call, { workIntent: deps.workIntent, activeProjectRoot: getActiveProjectRoot() });
    if (!preflight.skip) return undefined;
    if (preflight.adoptTarget && preflight.target && setActiveProjectRootIfValid(preflight.target, { force: true })) {
      const plan = await deps.persistProjectRootOnPlan(preflight.target);
      if (plan) deps.toolState.pendingSessionStatePlan = plan;
    }
    const output = preflight.message;
    deps.writeNotice("info", output);
    this.showCall(call);
    const result = { ok: true, output, exitCode: 0 };
    deps.emitToolResult(toolEventId, result, output);
    deps.writeToolOutput(toolEventId, "ok\n");
    return { ok: true, call, result, contextOutput: output };
  }

  private async authorize(decision: RiskDecision, scope: EngagementScope | undefined): Promise<SingleToolResult> {
    const { deps, call, toolEventId, parentSignal } = this;
    const { gate, action } = await evaluateToolEngagement({ scope, audit: auditLog }, call, deps.pentestSession);
    if (gate.blockedReason) return this.blocked(gate.blockedReason);
    const authorization = await authorizeToolExecution({
      call, toolEventId, parentSignal, level: decision.level, reason: decision.reason,
    }, {
      autoConfirm: Boolean(deps.options.autoConfirm), session: deps.session, confirmPort: deps.confirmPort,
      acquirePrompt: () => deps.promptMutex.acquire(parentSignal), writeToolBlocked: deps.writeToolBlocked, emitToolResult: deps.emitToolResult,
    });
    if (authorization.kind === "stop") return authorization.result;
    parentSignal.throwIfAborted();
    const plan = await loadSessionPlan(deps.session);
    if (plan && call.args.responder === true) {
      const conflict = this.checkOwnership();
      if (conflict) return conflict;
    }
    const dispatch = await resolveToolDispatch(this.planPorts(), call, plan);
    if (dispatch.kind === "reject") return this.reject(dispatch.reason);
    return this.execute(dispatch, gate, scope, action);
  }

  private planPorts(): ToolDispatchPorts {
    const { deps } = this;
    return {
      mutatePlan: mutator => mutatePlan(deps.session.sessionId, mutator), renderPlan: deps.writePlanUpdate,
      setPendingSessionStatePlan: plan => { deps.toolState.pendingSessionStatePlan = plan; }, notify: deps.writeNotice,
      getLedger: () => deps.toolState.taskWorkLedger, setLedger: ledger => { deps.toolState.taskWorkLedger = ledger; },
    };
  }

  private async execute(dispatch: Dispatch, gate: EngagementGateOutcome, scope: EngagementScope | undefined, action: EngagementAction | undefined): Promise<SingleToolResult> {
    const { deps, call, toolEventId, parentSignal } = this;
    let receipt: ToolResult | undefined;
    try {
      parentSignal.throwIfAborted();
      const conflict = this.checkOwnership();
      if (conflict) return conflict;
      let lease: PolicyLease | undefined;
      if (action) {
        lease = deps.engagementPolicy.acquire(scope, action);
        if (!lease.decision.allowed) {
          const target = lease.decision.normalizedTarget || action.target;
          return this.reject(outOfScopeToolMessage({ target, reason: lease.decision.reason, allowed: scope?.authorizedTargets }));
        }
      }
      const options = buildEngagementRunOptions({
        action, scope, normalizedTarget: gate.decision?.normalizedTarget, graph: gate.graph, record: gate.record, audit: auditLog,
      });
      const { supervised, jobId } = await this.supervise(dispatch, options, lease);
      receipt = supervised.result;
      if (supervised.kind === "cancelled") {
        deps.emitToolResult(toolEventId, receipt, receipt.output);
        return { ok: false, call, result: receipt, contextOutput: receipt.output, aborted: true };
      }
      if (receipt.suppressedRepeat) return this.suppressed(receipt);
      receipt = await this.reconcile(receipt, dispatch);
      return await this.finish(receipt, dispatch.dispatchedTaskId, jobId, gate);
    } finally {
      if (dispatch.delegation) await settleUnlinkedDelegation(this.planPorts(), dispatch.delegation.id, receipt);
    }
  }

  private async supervise(dispatch: Dispatch, options: EngagementRunOptions, lease: PolicyLease | undefined) {
    const { deps, call, toolEventId, parentSignal } = this;
    const { state } = deps.turnState();
    if (state === "understanding" || state === "exploring") deps.moveTurn("acting", `executing ${call.name}`);
    deps.options.onToolStart?.(call);
    deps.emit({ type: "tool-start", id: toolEventId });
    deps.writeStatus(call.name);
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    parentSignal.addEventListener("abort", onParentAbort);
    const { id: jobId, job } = createEphemeralToolJob(call, safeCwd(), deps.session.sessionId);
    jobManager.registerJob(jobId, job, controller);
    const watchdog = createToolWatchdog({
      toolName: call.name, stallBudgetMs: toolStallBudgetMs(call), hardBudgetMs: toolHardBudgetMs(call),
      graceMs: TOOL_ABORT_GRACE_MS, controller, notify: message => deps.writeNotice("warn", message),
    });
    watchdog.resetStallTimer();
    let liveBytes = 0;
    const onOutput = (chunk: string) => {
      if (controller.signal.aborted) return;
      watchdog.resetStallTimer();
      if (call.name === "fs.read" || !chunk) return;
      liveBytes += chunk.length;
      deps.writeToolOutput(toolEventId, chunk);
    };
    const supervised = await superviseToolExecution({
      watchdog, parentSignal, toolSignal: controller.signal, isAbortError, liveBytes: () => liveBytes,
      writeToolOutput: chunk => deps.writeToolOutput(toolEventId, chunk),
      updateJobStatus: (status, exitCode) => jobManager.updateJobStatus(jobId, status, exitCode),
      cleanup: () => {
        watchdog.dispose();
        lease?.release();
        parentSignal.removeEventListener("abort", onParentAbort);
      },
    }, () => this.startWork(dispatch, options, controller.signal, onOutput, watchdog));
    return { supervised, jobId };
  }

  private startMcp(signal: AbortSignal): Promise<ToolResult> | undefined {
    const { deps, call, toolEventId } = this;
    const runtime = deps.mcpRuntime;
    if (!runtime) return;
    const tool = runtime.getTool(call.name);
    if (!tool && !isCanonicalToolName(call.name)) return;
    if (tool?.serverName !== REA_SERVER) return runtime.callTool(call.name, call.args, { signal });
    return runtime.callTool(call.name, call.args, {
      signal, onProgress: message => {
        if (!signal.aborted) deps.writeToolOutput(toolEventId, `${message}\n`, { replace: true });
      },
    });
  }

  private startWork(dispatch: Dispatch, options: EngagementRunOptions, signal: AbortSignal, onOutput: (chunk: string) => void, watchdog: ToolWatchdog): Promise<ToolResult> {
    const remote = this.startMcp(signal);
    if (remote) return remote;
    const { deps, call } = this;
    let resume: (() => void) | undefined;
    const waiting = (text: string): void => {
      resume = watchdog.suspend();
      deps.writeNotice("info", text);
    };
    return withMainVerificationLane(deps.session.subagents, call, signal, waiting, (laneHeld) => {
      resume?.();
      return this.runLocal(dispatch, options, signal, onOutput, laneHeld);
    });
  }

  private runLocal(dispatch: Dispatch, options: EngagementRunOptions, signal: AbortSignal, onOutput: (chunk: string) => void, laneHeld: boolean): Promise<ToolResult> {
    const { deps, call, toolEventId } = this;
    const { delegation, dispatchedTaskId } = dispatch;
    const localCall = laneHeld && call.name === "shell.exec" ? { name: call.name, args: { ...call.args, background: "never" } } : call;
    return runToolCall(localCall, {
      signal, onOutput, confirmed: true, userPrompt: deps.prompt,
      requestSecret: request => (deps.options.requestSecret ?? stdioSecretRequester)({ ...request, operation: request.operation ?? call, signal }),
      userMessages: call.name === "terminal.send" ? deps.messages : undefined,
      llmProvider: deps.provider(), llmModel: deps.model(), fetchInlineBytes: fetchesPage(call) ? deps.fetchInlineBytes() : undefined,
      sessionId: deps.session.sessionId, taskId: delegation?.taskId, delegationId: delegation?.id, parentTaskId: dispatchedTaskId,
      ...(deps.session.subagents ? { fileGuard: deps.session.subagents.mainFileGuard } : {}),
      ...sharedTreeEnv(deps.session.subagents, call),
      wakeOnCompletion: true, ...(laneHeld ? {} : { monitor: { toolName: call.name, toolEventId } }), ...options,
    });
  }

  private async suppressed(result: ToolResult): Promise<SingleToolResult> {
    const { deps, call, toolEventId } = this;
    const output = result.output.endsWith("\n") ? result.output : `${result.output}\n`;
    deps.writeToolOutput(toolEventId, output, { replace: true });
    deps.emitToolResult(toolEventId, result, result.output);
    deps.options.onToolResult?.(call, result);
    const stateKey = deps.probeStateKey(call);
    deps.loopGuard.recordAttempt(deps.step(), call.name, call.args, true, result.exitCode, "", stateKey ? { stateKey } : undefined);
    await auditLog("tool.result", { call, ok: result.ok, exitCode: result.exitCode, output: result.output.slice(0, 4_000), suppressedRepeat: true });
    return { ok: result.ok, call, result, contextOutput: result.output, suppressedRepeat: true };
  }

  private async reconcile(raw: ToolResult, { delegation, dispatchedTaskId }: Dispatch): Promise<ToolResult> {
    const { deps, call, toolEventId } = this;
    const { result, adoptRoot, notice } = reconcileScaffoldOutcome(call, raw);
    if (adoptRoot) {
      setActiveProjectRootIfValid(adoptRoot, { force: true });
      const plan = await deps.persistProjectRootOnPlan(adoptRoot);
      if (plan) deps.toolState.pendingSessionStatePlan = plan;
    }
    if (notice) deps.writeNotice("info", notice);
    if (!result.backgroundJob) return result;
    const job = jobManager.getJob(result.backgroundJob.id);
    if (!job?.responder) return result;
    return linkResponderJobToPlan({
      ...this.planPorts(), loadPlan: () => loadSessionPlan(deps.session), linkJob: (id, patch) => jobManager.linkJob(id, patch),
    }, { job, call, toolEventId, delegationTaskId: delegation?.taskId, dispatchedTaskId }, result);
  }

  private async finish(result: ToolResult, taskId: string | undefined, jobId: string, gate: EngagementGateOutcome): Promise<SingleToolResult> {
    const { deps, call, toolEventId } = this;
    const { artifactPath, contextOutput } = await frameToolResult({
      step: deps.step(), saveArtifact: (savedCall, output) => saveToolOutput(savedCall, output),
      setJobArtifact: path => {
        const job = jobManager.getJob(jobId);
        if (job) job.artifactPath = path;
      },
      formatContext: formatToolContext, emitToolResult: (framed, text, path) => deps.emitToolResult(toolEventId, framed, text, path),
      onToolResult: deps.options.onToolResult, audit: auditLog,
      recordEngagementOutcome: async path => {
        if (gate.graph && gate.record) await recordEngagementOutcome(gate.graph, gate.record, { call, result, artifactPath: path });
      },
      recordLedgerCall: (ledgerCall, ok, path) => deps.workLedger.recordToolCall(ledgerCall, ok, path),
    }, call, result);
    await this.account(result, taskId, artifactPath);
    reportToolFailure({
      reflection: () => deps.loopGuard.getFailureReflection(), failureCount: () => deps.loopGuard.consecutiveFailureCount(),
      deferMessage: message => deps.deferredPostToolMessages.push(message), notify: deps.writeNotice,
    }, result.ok);
    const output = result.output.trim();
    if (output) deps.writeToolOutput(toolEventId, `${output}\n`, { replace: true });
    return { ok: result.ok, call, result, contextOutput };
  }

  private async account(result: ToolResult, dispatchedTaskId: string | undefined, artifactPath: string | undefined): Promise<void> {
    const { deps, call, toolEventId } = this;
    const stateKey = deps.probeStateKey(call);
    accountToolOutcome({
      outcomeState: deps.outcomeState, maxSteps: deps.maxSteps, codingSession: deps.codingSession(), identity: deps.session.identity,
      attemptCount: attempt => deps.loopGuard.getAttemptCount(attempt.name, attempt.args), moveTurn: deps.moveTurn,
      deferMessage: message => deps.deferredPostToolMessages.push(message),
      hasPlan: () => Boolean(deps.toolState.pendingSessionStatePlan?.tasks.length),
    }, deps.toolState, { call, result, toolEventId, artifactPath, dispatchedTaskId, probeStateKey: stateKey });
    await saveOutcomeState(deps.outcomeState);
    deps.loopGuard.recordAttempt(deps.step(), call.name, call.args, result.ok, result.exitCode, result.output, stateKey ? { stateKey } : undefined);
    const creditedPlan = await creditToolWork({
      getLedger: () => deps.toolState.taskWorkLedger, setLedger: ledger => { deps.toolState.taskWorkLedger = ledger; },
      bankLooseWork: receipt => deps.sessionLooseWork.push(receipt), persistTaskEvidence: deps.persistTaskEvidence,
      loadPlan: () => loadSessionPlan(deps.session), creditId: () => dispatchedTaskId,
    }, call, result);
    if (result.ok && isEvidenceWorkTool(call.name) && creditedPlan) deps.toolState.pendingSessionStatePlan = creditedPlan;
  }
}

import type { PolicyLease } from "../../../safety/engagement-policy.js";
import type { EngagementActionRecord, EngagementGraph } from "../../../store/engagement.js";
import type { ToolCall, ToolResult } from "../../../types.js";
import type { SingleToolResult } from "../contracts.js";
import { isCanonicalToolName } from "../../../mcp/names.js";
import { safeCwd } from "../../../os/cwd.js";
import { scratchDirFor } from "../../../prompts/index.js";
import { REA_SERVER } from "../../../rea/workflow.js";
import { classifyToolCall, isPentestToolCall } from "../../../safety/classifier.js";
import { auditLog } from "../../../store/logs.js";
import { loadSessionPlan } from "../../session-plan.js";
import { mutatePlan } from "../../../store/plan.js";
import { isScopeActive, loadScopeForSession } from "../../../store/scope.js";
import { MCP_CONTROL_TOOL_NAMES } from "../../../tools/definitions.js";
import { jobManager } from "../../../tools/jobs.js";
import { runToolCall } from "../../../tools/registry.js";
import { canonicalizeTurnCall } from "../loop/canonicalize-turn-call.js";
import { stdioSecretRequester } from "../../confirm-port.js";
import { saveOutcomeState } from "../../outcomes.js";
import { handlePlanTool, removePlanContextMessage } from "../../plan-tool.js";
import { extractProjectRootFromPlan, getActiveProjectRoot, setActiveProjectRootIfValid } from "../../project-root.js";
import { outOfScopeToolMessage } from "../../scope-context.js";
import { isAbortError } from "../../session-policy.js";
import { TOOL_ABORT_GRACE_MS, applyDestinationCwd, isEvidenceWorkTool, toolHardBudgetMs, toolStallBudgetMs } from "../../task-evidence.js";
import { fetchesPage, formatToolContext, saveToolOutput } from "../../tool-output-formatting.js";
import { accountToolOutcome } from "../../turn/outcome-accounting.js";
import { linkResponderJobToPlan } from "../../turn/responder-job-linkage.js";
import { reconcileScaffoldOutcome } from "../../turn/scaffold-outcome.js";
import { decideScaffoldPreflight } from "../../turn/scaffold-preflight.js";
import {
  autostartPlanTask,
  claimAutostartTask,
} from "../../turn/task-autostart.js";
import { invalidToolCall } from "../../turn/tool-call-preparation.js";
import { authorizeToolExecution } from "../../turn/tool-execution/authorization.js";
import { resolveToolDispatch } from "../../turn/tool-execution/dispatch.js";
import { recordEngagementOutcome } from "../../turn/tool-execution/engagement-checkpoint.js";
import { evaluateEngagementGate } from "../../turn/tool-execution/engagement-gate.js";
import { runToolGates } from "../../turn/tool-execution/gates.js";
import { LOOP_RESET_OUTPUT, evaluateLoopGuardBlock, evaluateToolGuards, readRetryReason } from "../../turn/tool-execution/guards.js";
import { runMetaTool } from "../../turn/tool-execution/meta-tools.js";
import { isHackerOrchestrationActive } from "../../subagents/hacker-types.js";
import { isMainAgentTargetCall } from "../../subagents/hacker-scope-guard.js";
import { getConfig, isHackerOrchestrationFeatureEnabled } from "../../../store/config.js";
import { askUserQuestions } from "./user-questions.js";
import { creditToolWork, frameToolResult, reportToolFailure } from "../../turn/tool-execution/result-framing.js";
import { buildEngagementRunOptions, createEphemeralToolJob } from "../../turn/tool-execution/run-setup.js";
import { superviseToolExecution } from "../../turn/tool-execution/supervision.js";
import { createToolWatchdog } from "../../turn/tool-watchdog.js";
import { scopeTargetForToolCall } from "../../../safety/classifier.js";
import { engagementActionsForToolCall } from "../../../safety/engagement-policy.js";
import type { SingleToolDeps } from "./deps.js";
import { isSubagentTool, runSubagentTool, subagentWriteOwner } from "../../subagents/tools.js";

function engagementTargetHosts(subagents: SingleToolDeps["session"]["subagents"]): string[] {
  const hosts = new Set<string>();
  for (const run of subagents?.list() ?? []) {
    if (!run.role) continue;
    for (const host of run.targetScope?.hosts ?? []) hosts.add(host);
  }
  return [...hosts];
}

async function mainAgentTargetProbe(call: ToolCall, session: SingleToolDeps["session"]): Promise<boolean> {
  if (call.name !== "web.fetch" && call.name !== "mcp.call") return isMainAgentTargetCall(call, undefined, []);
  const scope = await loadScopeForSession(session.sessionId);
  return isMainAgentTargetCall(call, scope, engagementTargetHosts(session.subagents));
}

const safeScopeTargetForToolCall = (call: ToolCall): string | undefined => {
  try {
    return scopeTargetForToolCall(call);
  } catch {
    return undefined;
  }
};

const safeEngagementActionsForToolCall = (
  call: ToolCall,
): ReturnType<typeof engagementActionsForToolCall> => {
  try {
    return engagementActionsForToolCall(call);
  } catch {
    return [];
  }
};

export const runSingleTool = async (
  deps: SingleToolDeps,
  rawCall: ToolCall,
  toolEventId: string,
  parentSignal: AbortSignal,
): Promise<SingleToolResult> => {

  const scratchDir = scratchDirFor(safeCwd());
  let call = canonicalizeTurnCall(rawCall, deps.mcpRuntime);

  const emitVisibleSyntheticReceipt = (
    result: ToolResult,
    summary: string,
  ): void => {
    if (!deps.alreadyPrintedIds.has(toolEventId)) {
      deps.writeToolCall(toolEventId, call);
      deps.alreadyPrintedIds.add(toolEventId);
    }
    deps.emit({ type: "tool-start", id: toolEventId });
    const output = result.output.endsWith("\n")
      ? result.output
      : `${result.output}\n`;
    deps.writeToolOutput(toolEventId, output);
    deps.emitToolResult(toolEventId, result, summary);
  };

  let engagementLease: PolicyLease | undefined;
  let engagementGraph: EngagementGraph | undefined;
  let engagementRecord: EngagementActionRecord | undefined;

  const invalid = invalidToolCall(call, deps.mcpRuntime, deps.options?.mode);
  if (invalid) {
    deps.loopGuard.recordAttempt(
      deps.step(),
      call.name,
      call.args,
      false,
      invalid.result.exitCode,
      invalid.reason,
    );
    deps.emitToolResult(toolEventId, invalid.result, invalid.reason);
    return {
      ok: false,
      call,
      result: invalid.result,
      contextOutput: invalid.reason,
      suppressedRepeat: true,
    };
  }

  const hackerOrchestration = isHackerOrchestrationActive({
    identity: deps.session.identity ?? "developer",
    mode: deps.options?.mode ?? "agent",
    isPlanMode: deps.isPlanMode,
    orchestrationEnabled: deps.session.subagents?.enabled === true,
    featureEnabled: isHackerOrchestrationFeatureEnabled(getConfig()),
  });
  if (hackerOrchestration && await mainAgentTargetProbe(call, deps.session)) {
    const reason = "Direct target interaction is restricted during orchestration. For follow-ups, use saved evidence, local checks or requested report edits directly. Do not start another assignment just to answer a question.";
    const result: ToolResult = { ok: false, exitCode: 1, output: reason };
    deps.loopGuard.recordAttempt(deps.step(), call.name, call.args, false, 1, reason);
    deps.emitToolResult(toolEventId, result, reason);
    return { ok: false, call, result, contextOutput: reason };
  }

  if (isSubagentTool(call.name)) {
    const result = await runSubagentTool(call, {
      manager: deps.session.subagents,
      provider: deps.provider(),
      model: deps.model(),
      cwd: getActiveProjectRoot() ?? safeCwd(),
      mode: deps.options?.mode ?? "agent",
      steering: deps.options?.steering,
      hackerOrchestration,
    }, parentSignal);
    emitVisibleSyntheticReceipt(result, result.output);
    return { ok: result.ok, call, result, contextOutput: result.output };
  }

  const owner = subagentWriteOwner(deps.session.subagents, call);
  if (owner) {
    const kind = owner.role ?? "implementation";
    const reason = `Blocked: ${call.name} targets files owned by running ${kind} subagent "${owner.title}" (${owner.id}). Leave its scope alone until it settles; wait for its result or stop it if the assignment is no longer needed.`;
    deps.writeToolBlocked(toolEventId, call.name, reason);
    const result = { ok: false, output: reason, exitCode: 1 };
    deps.emitToolResult(toolEventId, result, reason);
    return { ok: false, call, result, contextOutput: reason };
  }

  if (
    deps.options.mode === "ask" &&
    isCanonicalToolName(call.name) &&
    !MCP_CONTROL_TOOL_NAMES.has(call.name) &&
    deps.mcpRuntime?.getTool(call.name)?.readOnly !== true
  ) {
    const result = {
      ok: false,
      output: `Ask mode permits only active read-only MCP tools. ${call.name} did not run. Switch to agent mode for mutations.`,
      exitCode: 1,
    };
    emitVisibleSyntheticReceipt(result, result.output);
    return { ok: false, call, result, contextOutput: result.output };
  }

  if (call.name === "image.ocr" && !deps.imageOcrEnabled) {
    deps.writeNotice(
      "info",
      "skipped OCR because the original image is attached to the vision model",
    );
    const recoveryText =
      "The original image is attached to this message and you can inspect it directly. " +
      "Do not call image.ocr or infer text from OCR. Answer the user's question from the actual image pixels now.";
    const result = { ok: true, output: recoveryText };
    return { ok: true, call, result, contextOutput: recoveryText };
  }

  const guard = evaluateToolGuards({
    call,
    narrowNmapOperation: deps.narrowNmapOperation,
    narrowNmapDispatched: deps.toolState.narrowNmapDispatchCount,
  });
  if (guard.kind === "reject") {
    const result = { ok: false, output: guard.reason, exitCode: 1 };
    deps.emitToolResult(toolEventId, result, guard.reason);
    return { ok: false, call, result, contextOutput: guard.reason };
  }
  if (guard.kind === "proceed" && guard.consumesNarrowNmapScan) {
    deps.toolState.narrowNmapDispatchCount += 1;
  }

  const retryReason = readRetryReason(call.args);
  const currentProbeState = deps.probeStateKey(call);
  const loopCheck = deps.loopGuard.shouldBlock(call.name, call.args, {
    dependenciesChanged: deps.toolState.retryDependenciesChanged,
    environmentChanged: deps.toolState.retryEnvironmentChanged,
    ...(currentProbeState ? { stateKey: currentProbeState } : {}),
    ...(retryReason ? { retryReason } : {}),
  });
  const loopDecision = evaluateLoopGuardBlock(call, {
    verdict: loopCheck,
    priorObservation:
      loopCheck.kind === "unchanged-success"
        ? deps.loopGuard.getPriorObservation(call.name, call.args)
        : undefined,
  });
  if (loopDecision.kind === "reuse") {
    const result: ToolResult = {
      ok: true,
      output: loopDecision.reason,
      exitCode: 0,
    };
    emitVisibleSyntheticReceipt(result, loopDecision.reason);
    return {
      ok: true,
      call,
      result,
      contextOutput: loopDecision.reason,
      suppressedRepeat: true,
    };
  }
  if (loopDecision.kind === "warn-reject") {
    deps.writeNotice("warn", loopDecision.reason);
    const result = { ok: false, output: loopDecision.reason, exitCode: 1 };
    deps.emitToolResult(toolEventId, result, loopDecision.reason);
    return { ok: false, call, result, contextOutput: loopDecision.reason };
  }

  if (call.name === "loop.reset") {
    deps.loopGuard.resetAllSequenceCounts();
    const output = LOOP_RESET_OUTPUT;
    const result: ToolResult = { ok: true, output, exitCode: 0 };
    emitVisibleSyntheticReceipt(result, output);
    deps.loopGuard.recordAttempt(deps.step(), call.name, call.args, true, 0, output);
    return { ok: true, call, result, contextOutput: output };
  }

  if (deps.mcpRuntime && MCP_CONTROL_TOOL_NAMES.has(call.name)) {
    return deps.executeMcpAgentCall(deps.mcpRuntime, call, toolEventId);
  }

  const metaOutcome = await runMetaTool(
    {
      wake: {
        wakeTurn: deps.responderWakeTurn,
        notificationId: deps.responderWakeNotificationId,
        jobId: deps.responderWakeJobId,
        resultRevision: deps.responderWakeResultRevision,
      },
      pendingNotifications: () =>
        jobManager.getPendingNotifications(deps.session.sessionId),
      matchesWakeRevision: deps.matchesWakeRevision,
      isClaimed: (id) => deps.responderClaims.has(id),
      unreadResponderIds: () => deps.responderClaims.ids(),
      isPlanMode: deps.isPlanMode,
      identity: deps.session.identity,
      sessionId: deps.session.sessionId,
      noHistory: deps.session.noHistory,
      mode: deps.options.mode,
      orchestrationActive: hackerOrchestration,
      orchestrationSummary: () => deps.session.subagents?.orchestrationSummary(),
      onOrchestratedTurnEnd: (reason) => deps.session.subagents?.recordTurnEnd(reason),
      markRead: (id) => jobManager.markRead(id, deps.session.sessionId),
      releaseClaim: (id) => deps.responderClaims.delete(id),
      queueResponderLedger: (notification) =>
        deps.deferredResponderLedgerNotifications.push(notification),
      handlePlanTool: async (planCall) => {
        const planResult = await handlePlanTool(planCall, deps.session, {
          loopGuard: deps.loopGuard,
          step: deps.step(),
          autoApprove: !deps.isPlanMode,
          taskWork: { ledger: deps.toolState.taskWorkLedger, looseWork: deps.sessionLooseWork },
          qualityGate: !deps.toolState.planDraftRejected,
        });
        if (planResult.qualityRejected) deps.toolState.planDraftRejected = true;
        return planResult;
      },
      askUser: (questionCall) =>
        askUserQuestions(
          {
            ask: deps.options.askUser, identity: deps.session.identity, signal: parentSignal,
            acquirePrompt: deps.promptMutex.acquire,
          },
          questionCall,
        ),
      recordAttempt: (attemptedCall, ok) =>
        deps.loopGuard.recordAttempt(
          deps.step(),
          attemptedCall.name,
          attemptedCall.args,
          ok,
          0,
        ),
      showCall: (shownCall) => {
        if (deps.alreadyPrintedIds.has(toolEventId)) return;
        deps.writeToolCall(toolEventId, shownCall);
        deps.alreadyPrintedIds.add(toolEventId);
      },
      notify: deps.writeNotice,
      emitToolResult: (result, contextOutput) =>
        deps.emitToolResult(toolEventId, result, contextOutput),
      writeToolOutput: (chunk) => deps.writeToolOutput(toolEventId, chunk),
      renderPlan: deps.writePlanUpdate,
      adoptProjectRoot: (plan) => {
        const root = extractProjectRootFromPlan(plan);
        if (root) setActiveProjectRootIfValid(root);
      },
      setPendingSessionStatePlan: (plan) => {
        deps.toolState.pendingSessionStatePlan = plan;
      },
      clearPlanContext: () => {
        deps.toolState.taskWorkLedger = null;
        removePlanContextMessage(deps.messages);
        deps.emit({ type: "plan-cleared", sessionId: deps.session.sessionId });
      },
      setTaskWork: ({ ledger, looseWork }) => {
        deps.toolState.taskWorkLedger = ledger;
        if (looseWork !== deps.sessionLooseWork) {
          deps.sessionLooseWork.splice(0, deps.sessionLooseWork.length, ...looseWork);
        }
      },
    },
    call,
  );
  if (metaOutcome.kind === "handled") return metaOutcome.result;

  const scope = await loadScopeForSession(deps.session.sessionId);
  const decision =
    deps.mcpRuntime?.classify(call.name) ?? classifyToolCall(call, { scope });
  await auditLog("tool.classified", {
    call,
    decision,
    scope: isScopeActive(scope) ? (scope.name ?? "(unnamed)") : "(none)",
  });

  const livePlanForPreGate = await loadSessionPlan(deps.session);

  const gateDecision = await runToolGates(
    {
      isPlanMode: deps.isPlanMode,
      planApproved: () => deps.session.planApproved.value,
      identity: deps.session.identity,
      scratchDir,
      mcpSafe: (gatedCall) =>
        deps.mcpRuntime?.classify(gatedCall.name)?.level === "safe",
      loadPlan: () => loadSessionPlan(deps.session),
      notify: deps.writeNotice,
      showCall: (shownCall) => {
        if (deps.alreadyPrintedIds.has(toolEventId)) return;
        deps.writeToolCall(toolEventId, shownCall);
        deps.alreadyPrintedIds.add(toolEventId);
      },
      emitToolResult: (result, contextOutput) =>
        deps.emitToolResult(toolEventId, result, contextOutput),
      writeToolOutput: (chunk) => deps.writeToolOutput(toolEventId, chunk),
    },
    call,
    decision.level,
    livePlanForPreGate,
  );
  if (gateDecision.kind === "stop") return gateDecision.result;

  if (deps.session.planApproved.value) {
    const livePlanForGate = await loadSessionPlan(deps.session);
    if (livePlanForGate) {
      const autostartedPlan = await autostartPlanTask(livePlanForGate, call, {
        openTask: async (taskId) => {
          const committed = await mutatePlan(deps.session.sessionId, (draft) =>
            claimAutostartTask(draft, taskId),
          );
          if (committed.ok && committed.plan) return committed.plan;
          if (committed.reason === "no-change") return undefined;
          throw new Error(
            `Task autostart was not durably committed (${committed.reason ?? "persist-failed"})`,
          );
        },
        renderPlan: deps.writePlanUpdate,
        notify: (message) => deps.writeNotice("info", message),
        getLedger: () => deps.toolState.taskWorkLedger,
        setLedger: (ledger) => {
          deps.toolState.taskWorkLedger = ledger;
        },
      });
      if (autostartedPlan) {
        deps.toolState.pendingSessionStatePlan = autostartedPlan;
      }
    }
  }

  call = applyDestinationCwd(
    call,
    deps.destinationHint ?? getActiveProjectRoot(),
  );

  const scaffoldPreflight = decideScaffoldPreflight(call, {
    workIntent: deps.workIntent,
    activeProjectRoot: getActiveProjectRoot(),
  });
  if (scaffoldPreflight.skip) {
    if (
      scaffoldPreflight.adoptTarget &&
      scaffoldPreflight.target &&
      setActiveProjectRootIfValid(scaffoldPreflight.target, { force: true })
    ) {
      const rootPlan = await deps.persistProjectRootOnPlan(
        scaffoldPreflight.target,
      );
      if (rootPlan) deps.toolState.pendingSessionStatePlan = rootPlan;
    }
    const message = scaffoldPreflight.message;
    deps.writeNotice("info", message);
    if (!deps.alreadyPrintedIds.has(toolEventId)) {
      deps.writeToolCall(toolEventId, call);
      deps.alreadyPrintedIds.add(toolEventId);
    }
    const result = { ok: true, output: message, exitCode: 0 };
    deps.emitToolResult(toolEventId, result, message);
    deps.writeToolOutput(toolEventId, "ok\n");
    return {
      ok: true,
      call,
      result,
      contextOutput: message,
    };
  }

  const scopeTarget = safeScopeTargetForToolCall(call);
  const engagementActions =
    deps.pentestSession || isPentestToolCall(call) || Boolean(scope)
      ? safeEngagementActionsForToolCall(call)
      : [];
  const engagementAction = engagementActions[0];
  const engagementGate = await evaluateEngagementGate(
    {
      scope,
      audit: (event, payload) => auditLog(event, payload),
    },
    call,
    engagementActions,
    scopeTarget,
  );
  const engagementDecision = engagementGate.decision;
  engagementGraph = engagementGate.graph;
  engagementRecord = engagementGate.record;
  if (engagementGate.blockedReason) {
    const reason = engagementGate.blockedReason;
    deps.writeToolBlocked(toolEventId, call.name, reason);
    const result = { ok: false, output: reason, exitCode: 1 };
    deps.emitToolResult(toolEventId, result, reason);
    return { ok: false, call, result, contextOutput: reason };
  }

  const authorization = await authorizeToolExecution(
    {
      call,
      toolEventId,
      parentSignal,
      level: decision.level,
      reason: decision.reason,
    },
    {
      autoConfirm: Boolean(deps.options.autoConfirm),
      session: deps.session,
      confirmPort: deps.confirmPort,
      acquirePrompt: () => deps.promptMutex.acquire(),
      writeToolBlocked: deps.writeToolBlocked,
      emitToolResult: deps.emitToolResult,
    },
  );
  if (authorization.kind === "stop") return authorization.result;

  parentSignal.throwIfAborted();
  const planAtDispatch = await loadSessionPlan(deps.session);
  const dispatch = await resolveToolDispatch(
    {
      mutatePlan: (mutator) => mutatePlan(deps.session.sessionId, mutator),
      renderPlan: deps.writePlanUpdate,
      setPendingSessionStatePlan: (plan) => {
        deps.toolState.pendingSessionStatePlan = plan;
      },
      notify: deps.writeNotice,
      getLedger: () => deps.toolState.taskWorkLedger,
      setLedger: (ledger) => {
        deps.toolState.taskWorkLedger = ledger;
      },
    },
    call,
    planAtDispatch,
  );
  if (dispatch.kind === "reject") {
    const result = { ok: false, output: dispatch.reason, exitCode: 1 };
    deps.emitToolResult(toolEventId, result, dispatch.reason);
    return { ok: false, call, result, contextOutput: dispatch.reason };
  }
  const { dispatchedTaskId, delegation } = dispatch;

  if (engagementAction) {
    engagementLease = deps.engagementPolicy.acquire(scope, engagementAction);
    if (!engagementLease.decision.allowed) {
      const target = engagementLease.decision.normalizedTarget || engagementAction.target;
      const reason = outOfScopeToolMessage({
        target,
        reason: engagementLease.decision.reason,
        allowed: scope?.authorizedTargets,
      });
      const result = { ok: false, output: reason, exitCode: 1 };
      deps.emitToolResult(toolEventId, result, reason);
      return { ok: false, call, result, contextOutput: reason };
    }
  }
  if (deps.turnState().state === "understanding" || deps.turnState().state === "exploring") {
    deps.moveTurn("acting", `executing ${call.name}`);
  }
  deps.options.onToolStart?.(call);
  deps.emit({ type: "tool-start", id: toolEventId });
  deps.writeStatus(call.name);


  const toolAc = new AbortController();
  const onParentAbort = () => toolAc.abort();
  parentSignal.addEventListener("abort", onParentAbort);

  let result: ToolResult;
  let liveBytes = 0;
  const printLive = (chunk: string): void => {
    if (call.name === "fs.read") return;
    if (!chunk) return;
    liveBytes += chunk.length;
    const indented = chunk.replace(/\r/g, "").replace(/\n(?!$)/g, "\n  ");
    const body = indented.startsWith("\n") ? indented : `  ${indented}`;
    deps.writeToolOutput(toolEventId, chunk);
  };

  const { id: jobId, job: backgroundJob } = createEphemeralToolJob(
    call,
    safeCwd(),
    deps.session.sessionId,
  );
  jobManager.registerJob(jobId, backgroundJob, toolAc);


  const watchdog = createToolWatchdog({
    toolName: call.name,
    stallBudgetMs: toolStallBudgetMs(call),
    hardBudgetMs: toolHardBudgetMs(call),
    graceMs: TOOL_ABORT_GRACE_MS,
    controller: toolAc,
    notify: (message) => deps.writeNotice("warn", message),
  });
  watchdog.resetStallTimer();

  const engagementRunOptions = buildEngagementRunOptions({
    action: engagementAction,
    scope,
    normalizedTarget: engagementDecision?.normalizedTarget,
    graph: engagementGraph,
    record: engagementRecord,
    audit: (event, payload) => auditLog(event, payload),
  });

  const mcpTool = deps.mcpRuntime?.getTool(call.name);
  const startToolWork = (): Promise<ToolResult> =>
      deps.mcpRuntime !== undefined &&
      (mcpTool !== undefined || isCanonicalToolName(call.name))
        ? deps.mcpRuntime.callTool(call.name, call.args, {
          signal: toolAc.signal,
          ...(mcpTool?.serverName === REA_SERVER ? {
            onProgress: (message) => {
              if (!toolAc.signal.aborted) deps.writeToolOutput(toolEventId, `${message}\n`, { replace: true });
            },
          } : {}),
        })
        : runToolCall(call, {
      signal: toolAc.signal,
      requestSecret: (request) => (deps.options.requestSecret ?? stdioSecretRequester)({ ...request, operation: request.operation ?? call, signal: toolAc.signal }),
      onOutput: (chunk) => {
        if (toolAc.signal.aborted) return;
        watchdog.resetStallTimer();
        printLive(chunk);
      },
      confirmed: true,
      userPrompt: deps.prompt,
      ...(call.name === "terminal.send" ? { userMessages: deps.messages } : {}),
      llmProvider: deps.provider(),
      llmModel: deps.model(),
      fetchInlineBytes: fetchesPage(call) ? deps.fetchInlineBytes() : undefined,
      sessionId: deps.session.sessionId,
      ...(delegation?.taskId ? { taskId: delegation.taskId } : {}),
      ...(delegation ? { delegationId: delegation.id } : {}),
      ...(dispatchedTaskId ? { parentTaskId: dispatchedTaskId } : {}),
      wakeOnCompletion: true,
      monitor: {
        toolName: call.name,
        toolEventId,
      },
      ...engagementRunOptions,
    });

  const supervised = await superviseToolExecution(
    {
      watchdog,
      parentSignal,
      toolSignal: toolAc.signal,
      isAbortError,
      liveBytes: () => liveBytes,
      writeToolOutput: (chunk) => deps.writeToolOutput(toolEventId, chunk),
      updateJobStatus: (status, exitCode) =>
        jobManager.updateJobStatus(jobId, status, exitCode),
      cleanup: () => {
        watchdog.dispose();
        engagementLease?.release();
        parentSignal.removeEventListener("abort", onParentAbort);
      },
    },
    startToolWork,
  );
  result = supervised.result;
  if (supervised.kind === "cancelled") {
    deps.emitToolResult(toolEventId, result, result.output);
    return {
      ok: false,
      call,
      result,
      contextOutput: result.output,
      aborted: true,
    };
  }

  if (result.suppressedRepeat) {
    const contextOutput = result.output;
    const output = result.output.endsWith("\n")
      ? result.output
      : `${result.output}\n`;
    deps.writeToolOutput(toolEventId, output, { replace: true });
    deps.emitToolResult(toolEventId, result, contextOutput);
    deps.options.onToolResult?.(call, result);
    const suppressedProbeState = deps.probeStateKey(call);
    deps.loopGuard.recordAttempt(
      deps.step(),
      call.name,
      call.args,
      true,
      result.exitCode,
      "",
      suppressedProbeState ? { stateKey: suppressedProbeState } : undefined,
    );
    await auditLog("tool.result", {
      call,
      ok: result.ok,
      exitCode: result.exitCode,
      output: result.output.slice(0, 4_000),
      suppressedRepeat: true,
    });
    return {
      ok: result.ok,
      call,
      result,
      contextOutput,
      suppressedRepeat: true,
    };
  }

  const scaffoldOutcome = reconcileScaffoldOutcome(call, result);
  result = scaffoldOutcome.result;
  if (scaffoldOutcome.adoptRoot) {
    setActiveProjectRootIfValid(scaffoldOutcome.adoptRoot, { force: true });
    const rootPlan = await deps.persistProjectRootOnPlan(scaffoldOutcome.adoptRoot);
    if (rootPlan) deps.toolState.pendingSessionStatePlan = rootPlan;
  }
  if (scaffoldOutcome.notice) {
    deps.writeNotice("info", scaffoldOutcome.notice);
  }

  if (delegation?.taskId && !result.backgroundJob) {
    const delegationId = delegation.id;
    const settledState = result.ok ? "skipped" : "failed";
    const settlement = await mutatePlan(deps.session.sessionId, (draft) => {
      const child = draft.tasks.find(
        (task) => task.delegationId === delegationId,
      );
      if (!child) return false;
      child.state = settledState;
      child.note = result.ok
        ? `toolState.delegation=${delegationId} ran in the foreground; no durable job was created`
        : `toolState.delegation=${delegationId} failed to launch`;
      return true;
    });
    if (settlement.ok && settlement.plan) {
      deps.toolState.pendingSessionStatePlan = settlement.plan;
      deps.writePlanUpdate(settlement.plan);
    } else if (settlement.reason !== "no-change") {
      throw new Error(
        `Delegation settlement was not durably committed (${settlement.reason ?? "persist-failed"})`,
      );
    }
  }

  if (result.backgroundJob) {
    const durableJob = jobManager.getJob(result.backgroundJob.id);
    if (durableJob?.responder) {
      result = await linkResponderJobToPlan(
        {
          loadPlan: () =>
            loadSessionPlan(deps.session),
          mutatePlan: (mutator) => mutatePlan(deps.session.sessionId, mutator),
          linkJob: (jobIdToLink, patch) =>
            jobManager.linkJob(jobIdToLink, patch),
          renderPlan: deps.writePlanUpdate,
          setPendingSessionStatePlan: (plan) => {
            deps.toolState.pendingSessionStatePlan = plan;
          },
          notify: deps.writeNotice,
        },
        {
          job: durableJob,
          call,
          toolEventId,
          delegationTaskId: delegation?.taskId,
          dispatchedTaskId,
        },
        result,
      );
    }
  }

  const framed = await frameToolResult(
    {
      step: deps.step(),
      saveArtifact: (savedCall, savedOutput) =>
        saveToolOutput(savedCall, savedOutput),
      setJobArtifact: (artifactPath) => {
        const storedJob = jobManager.getJob(jobId);
        if (storedJob) storedJob.artifactPath = artifactPath;
      },
      formatContext: formatToolContext,
      emitToolResult: (framedResult, contextText, artifactPath) =>
        deps.emitToolResult(
          toolEventId,
          framedResult,
          contextText,
          artifactPath,
        ),
      onToolResult: deps.options.onToolResult,
      audit: (event, payload) => auditLog(event, payload),
      recordEngagementOutcome: async (artifactPath) => {
        if (!engagementGraph || !engagementRecord) return;
        await recordEngagementOutcome(engagementGraph, engagementRecord, {
          call,
          result,
          artifactPath,
        });
      },
      recordLedgerCall: (ledgerCall, ok, artifactPath) =>
        deps.workLedger.recordToolCall(ledgerCall, ok, artifactPath),
    },
    call,
    result,
  );
  const output = result.output.trim();
  const savedOutputPath = framed.artifactPath;
  const contextOutput = framed.contextOutput;

  const completedProbeState = deps.probeStateKey(call);
  const accountingState = {
    retryDependenciesChanged: deps.toolState.retryDependenciesChanged,
    retryEnvironmentChanged: deps.toolState.retryEnvironmentChanged,
    governorState: deps.toolState.governorState,
    governorReflects: deps.toolState.governorReflects,
    lastGovernorReason: deps.toolState.lastGovernorReason,
  };
  accountToolOutcome(
    {
      outcomeState: deps.outcomeState,
      maxSteps: deps.maxSteps,
      codingSession: deps.codingSession(),
      identity: deps.session.identity,
      attemptCount: (attemptedCall) =>
        deps.loopGuard.getAttemptCount(attemptedCall.name, attemptedCall.args),
      moveTurn: deps.moveTurn,
      deferMessage: (message) => deps.deferredPostToolMessages.push(message),
    },
    accountingState,
    {
      call,
      result,
      toolEventId,
      artifactPath: savedOutputPath,
      dispatchedTaskId,
      probeStateKey: completedProbeState,
    },
  );
  deps.toolState.retryDependenciesChanged = accountingState.retryDependenciesChanged;
  deps.toolState.retryEnvironmentChanged = accountingState.retryEnvironmentChanged;
  deps.toolState.governorState = accountingState.governorState;
  deps.toolState.governorReflects = accountingState.governorReflects;
  deps.toolState.lastGovernorReason = accountingState.lastGovernorReason;
  await saveOutcomeState(deps.outcomeState);

  deps.loopGuard.recordAttempt(
    deps.step(),
    call.name,
    call.args,
    result.ok,
    result.exitCode,
    result.output,
    completedProbeState ? { stateKey: completedProbeState } : undefined,
  );

  const creditedPlan = await creditToolWork(
    {
      getLedger: () => deps.toolState.taskWorkLedger,
      setLedger: (ledger) => {
        deps.toolState.taskWorkLedger = ledger;
      },
      bankLooseWork: (receipt) => deps.sessionLooseWork.push(receipt),
      persistTaskEvidence: deps.persistTaskEvidence,
      loadPlan: () => loadSessionPlan(deps.session),
      creditId: () => dispatchedTaskId,
    },
    call,
    result,
  );
  if (result.ok && isEvidenceWorkTool(call.name)) {
    deps.toolState.pendingSessionStatePlan =
      creditedPlan ?? deps.toolState.pendingSessionStatePlan;
  }

  reportToolFailure(
    {
      reflection: () => deps.loopGuard.getFailureReflection(),
      failureCount: () => deps.loopGuard.consecutiveFailureCount(),
      deferMessage: (message) => deps.deferredPostToolMessages.push(message),
      notify: deps.writeNotice,
    },
    result.ok,
  );

  if (output) {
    const fullChunk = output.endsWith("\n") ? output : `${output}\n`;
    deps.writeToolOutput(toolEventId, fullChunk, { replace: true });
  }

  return { ok: result.ok, call, result, contextOutput };
};

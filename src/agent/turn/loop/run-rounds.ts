import { routeCompletionBudget } from "./output-budget.js";
import { batchLane } from "./call-scheduling.js";
import type { BoundCall } from "../contracts.js";
import type { EmptyResponseState } from "./empty-response.js";
import type { OutputBudgetState } from "./output-budget.js";
import type { RecordedToolResult } from "./round-recorder.js";
import type { ReplayedOccurrence } from "./wire-occurrences.js";
import type { ToolResult } from "../../../types.js";
import { appendAssistantWithTools } from "../../tool-history.js";
import { namedToolProblem } from "../../parser/parse-entry.js";
import { bindToolCalls } from "./call-binding.js";
import { buildRichStopSummary } from "../../stop-summary.js";
import { buildTurnHistory } from "../../tool-call-parser.js";
import { closeOutRound } from "./round-closeout.js";
import { codingSessionFromContext } from "../../progress-pause-policy.js";
import { countToolFences } from "../../tool-call-parser.js";
import { createRoundRecorder } from "./round-recorder.js";
import { createRoundState } from "./round-state.js";
import { createToolResultRecorder } from "../tool-result-recorder.js";
import { decidePlanCallDeferral } from "./plan-call-deferral.js";
import { executeToolGroups } from "./group-execution.js";
import { getActiveProjectRoot } from "../../project-root.js";
import { safeCwd } from "../../../os/cwd.js";
import { groupToolCallsForExecution } from "../../tool-call-parser.js";
import { handleEmptyResponse } from "./empty-response.js";
import { handleOutputBudgetExhaustion } from "./output-budget.js";
import { isProviderMeasuredPrompt } from "../../../llm/provider-context-usage.js";
import { loadPlan } from "../../../store/plan.js";
import { loadScopeForSession } from "../../../store/scope.js";
import { looksLikeTruncatedToolCall } from "../../tool-call-parser.js";
import { outputBudgetExhausted } from "./output-budget.js";
import { recognizeBareToolJson } from "../../tool-call-parser.js";
import { reconcileToolCallIds } from "./call-binding.js";
import { saveOutcomeState } from "../../outcomes.js";
import { settleUnrunCalls } from "./unrun-calls.js";
import { suppressRepeatedActionSequence } from "./sequence-suppression.js";
import type { NativeToolCall, ToolCall } from "../../../types.js";
import {
  clearDegradedToolModels,
  isTextOnlyModel,
  markDegradedToolModel,
} from "../../../llm/tool-protocol.js";
import { getConfig, isHackerOrchestrationFeatureEnabled } from "../../../store/config.js";
import { auditLog } from "../../../store/logs.js";
import { jobManager } from "../../../tools/jobs.js";
import { rememberThinking } from "../../../ui/thinking.js";
import { collapseRepeatedText, looksLikePromptLeak, parseToolCall, textBeforeToolCall } from "../../tool-call-parser.js";
import { accountCompletionUsage, interpretCompletion } from "./completion-interpretation.js";
import { firstNativeToolCall, publishToolCards, syncNativeToolCallCards } from "./native-tool-calls.js";
import { canonicalizeTurnCall } from "./canonicalize-turn-call.js";
import { hasTruncatedNativeWrite, salvageTruncatedNativeWrite } from "./native-write-salvage.js";
import { requestRound } from "./round-request.js";
import { createStreamSession } from "./stream-session.js";
import type { TurnOutcome } from "../../turn-outcome.js";
import type { TurnLoopDeps } from "./deps.js";
import { resolveAnswerPath, finishWithAnswer } from "./answer-path.js";
import { TURN_END_TOOL_NAME, turnEndFallbackText } from "../../turn-end.js";
import { SubagentInbox, SubagentInboxCapacityError } from "../subagent-inbox.js";
import { isHackerOrchestrationActive } from "../../subagents/hacker-types.js";
import { retireRejectedReasoningReplay } from "../../../llm/routing/attempt-request.js";
import { resolveEffectiveContextLimit } from "../../request-accounting.js";
import { reconcileProviderMeasurement } from "../provider-measurement.js";
import { stripToolCallSurfaces } from "../../../ui-core/rendering/strip-tool-surfaces.js";
import { imageBudgetFor } from "../../../attachments/image-content.js";
import { imageRetentionLimits, releaseStaleImages } from "../../../attachments/image-retention.js";
import { maybeAppendSecurityReminder, SECURITY_REMINDER_TOAST } from "../../security-reminders.js";

export const runTurnRounds = async (
  deps: TurnLoopDeps,
  input: { readonly delay: (ms: number) => Promise<void> },
): Promise<TurnOutcome> => {
  const hackerMode = isHackerOrchestrationActive({
    identity: deps.identity,
    mode: deps.options.mode ?? "agent",
    isPlanMode: deps.isPlanMode,
    orchestrationEnabled: deps.session.subagents?.enabled === true,
    featureEnabled: isHackerOrchestrationFeatureEnabled(getConfig()),
  });
  const subagentInbox = new SubagentInbox(
    deps.session.subagents,
    deps.session.sessionId,
    deps.messages,
    { hackerMode },
  );
  clearDegradedToolModels();
  for (let iteration = 0; iteration < deps.maxIterations; iteration += 1) {

    deps.outputState.visibleCommitted = false;
    deps.loop.step = deps.counters.productiveSteps;
    deps.options.signal?.throwIfAborted();


    let call: ToolCall | undefined;
    let assistantText: {
      visible: string;
      thinkContent: string;
      hasThinking: boolean;
    };
    let canonicalAssistantVisible = "";
    let recoveredFromBareJson = false;

    if (deps.loop.pendingCalls.length > 0) {

      call = canonicalizeTurnCall(deps.loop.pendingCalls.shift()!, deps.mcpRuntime);
      assistantText = { visible: "", thinkContent: "", hasThinking: false };
      const batchStatus = `  ↳ continuing batch (${deps.loop.pendingCalls.length} more queued)\n`;
      deps.writeStatus(batchStatus);
    } else {

      releaseStaleImages(
        deps.messages,
        imageRetentionLimits(imageBudgetFor(deps.loop.provider, deps.loop.model)),
      );
      await deps.maybeAutoCompact("auto-token-budget");
      subagentInbox.prepareInventory();
      const responderDelivery = deps.refreshResponderInbox();
      const inboxLimit = resolveEffectiveContextLimit({
        provider: deps.loop.provider,
        model: deps.loop.model,
        contextLimitTokens: deps.currentContextLimitTokens(),
      }).effectiveSafeTokens;
      const prepareSubagentDeliveries = () => subagentInbox.prepare({
        maxRequestTokens: inboxLimit ?? deps.estimateNextRequestTokens(deps.messages) + 8_192,
        estimateTokens: deps.estimateNextRequestTokens,
      });
      let subagentDeliveries;
      try {
        subagentDeliveries = prepareSubagentDeliveries();
      } catch (error) {
        if (!(error instanceof SubagentInboxCapacityError)) throw error;
        await deps.maybeAutoCompact("subagent-result-delivery", { bypassThreshold: true });
        subagentDeliveries = prepareSubagentDeliveries();
      }

      const securityReminder = maybeAppendSecurityReminder({
        messages: deps.messages,
        session: deps.session,
        isPlanMode: deps.isPlanMode,
        mode: deps.options.mode,
        identity: deps.identity,
        pentestActive: deps.pentestLikeTurn || deps.pentestSession,
        idleOrSocialPrompt: deps.idleOrSocialPrompt,
        estimateTokens: deps.estimateNextRequestTokens,
        measureTokens: deps.measureRequestTokens,
        effectiveSafeTokens: inboxLimit,
      });
      if (securityReminder.reminded) {
        deps.writeNotice("info", SECURITY_REMINDER_TOAST);
      }

      const streamLabel =
        deps.loop.step === 0 ? "waiting" : `step ${deps.loop.step + 1}`;
      deps.emit({ type: "status", text: streamLabel });
      let toolsAttached = false;
      const previousRequest = deps.loop.lastSuccessfulRequestSnapshot;
      let currentRequest: typeof previousRequest;
      const streamSession = createStreamSession({
        emitStatus: (text) => deps.emit({ type: "status", text }),
        emitAssistantDelta: (text) => deps.emit({ type: "assistant-delta", text }),
        emitThinkingDelta: (text, deferred) => deps.emit({ type: "thinking-delta", text, ...(deferred ? { deferred } : {}) }),
        writeStatus: deps.writeStatus,
        notify: deps.writeNotice,
        writeToolCall: deps.writeToolCall,
        writePendingToolCall: (id, name) => deps.emit({ type: "tool-call-pending", id, name }),
        writeToolBlocked: deps.writeToolBlocked,
        nextToolEventId: () => deps.nextToolEventId(),
        markPrinted: (eventId) => deps.alreadyPrintedIds.add(eventId),
        nativeToolsAttached: () => toolsAttached,
        mcpRuntime: deps.mcpRuntime,
        onSuccessfulRequest: (snapshot) => {
          currentRequest = snapshot;
          if (snapshot.forceReasoningReplay === false) retireRejectedReasoningReplay(deps.messages, snapshot.provider, snapshot.model);
          deps.loop.lastSuccessfulRequestSnapshot = snapshot;
          deps.options.onSuccessfulRequest?.(snapshot);
        },
      });
      const deferredToolCalls = streamSession.deferredToolCalls;
      const streamedNativeCallNames = streamSession.streamedNativeCallNames;
      const callIds = streamSession.callIds;
      const requested = await requestRound(deps, {
        streamSession,
        responderDelivery,
        delay: input.delay,
        setToolsAttached: (attached) => {
          toolsAttached = attached;
        },
      });
      if (requested.kind === "continue") continue;
      const completion = requested.completion;
      deps.options.signal?.throwIfAborted();
      subagentInbox.acknowledge(subagentDeliveries, currentRequest?.messages ?? deps.messages);
      toolsAttached = requested.toolsAttached;
      if (responderDelivery) {
        if (!jobManager.markDelivered(responderDelivery.id, deps.session.sessionId)) {
          jobManager.releaseResponderNotificationClaim(responderDelivery.id);
        }
      }
      const routeChanged =
        deps.loop.provider !== completion.provider ||
        deps.loop.model !== completion.model;
      deps.loop.provider = completion.provider;
      deps.loop.model = completion.model;
      if (routeChanged) {
        deps.loop.providerMeasurement = undefined;
        deps.loop.pendingMeasurementSpike = undefined;
      }
      const measurementUpdate = completion.usage &&
        isProviderMeasuredPrompt(completion.usage) &&
        completion.provider === deps.loop.provider &&
        completion.model === deps.loop.model
        ? reconcileProviderMeasurement({
            previous: deps.loop.providerMeasurement,
            pendingSpike: deps.loop.pendingMeasurementSpike,
            measuredTokens: completion.usage.promptTokens,
            estimatedTokens: deps.estimateNextRequestTokens(deps.messages),
          })
        : undefined;
      await accountCompletionUsage(
        {
          previousRequest,
          currentRequest,
          dispatchedRawRequestTokens: deps.loop.dispatchedRawRequestTokens,
          dispatchedRequestRoute: deps.loop.dispatchedRequestRoute,
          skipCalibrationObservation: measurementUpdate?.rejected === true,
          emitTokenUsage: ({ usage, provider: usageProvider, model: usageModel, api, attempt }) => {
            if (
              measurementUpdate &&
              isProviderMeasuredPrompt(usage) &&
              usageProvider === deps.loop.provider &&
              usageModel === deps.loop.model
            ) {
              deps.loop.providerMeasurement = measurementUpdate.measurement;
              deps.loop.pendingMeasurementSpike = measurementUpdate.pendingSpike;
            }
            deps.emit({
              type: "token-usage",
              usage,
              model: usageModel,
              provider: usageProvider,
              ...(api ? { api } : {}),
              ...(attempt ? { attempt } : {}),
            });
          },
          emitDiscardedUsage: ({ usage, provider: usageProvider, model: usageModel }) =>
            deps.emit({
              type: "token-usage",
              usage,
              model: usageModel,
              provider: usageProvider,
              auxiliary: true,
            }),
          audit: (event, payload) => auditLog(event, payload),
        },
        completion,
      );
      streamSession.finishDeltaParser();
      const restickied = deps.resolveNativeTools(
        deps.loop.provider,
        deps.loop.model,
      );
      deps.setDialect(restickied.dialect, restickied.native);
      const usedNativeProtocol = Boolean(completion.toolCalls?.length) ||
        (toolsAttached && !isTextOnlyModel(deps.loop.provider, deps.loop.model));

      const interpreted = interpretCompletion({
        completion,
        streamedReasoningText: streamSession.streamedReasoningText(),
        interruptedVisible: deps.loop.interruptedVisible,
      });
      if (interpreted.thinkContent) rememberThinking(interpreted.thinkContent);
      canonicalAssistantVisible = interpreted.canonicalVisible;
      assistantText = interpreted.assistantText;
      const retryReasoning = interpreted.retryReasoning;
      const commitAssistantRetry = (historyText: string): void => {
        const hasShownToolCall = deferredToolCalls.some((entry) => entry.shown);
        if (!hasShownToolCall) {
          const displayText = textBeforeToolCall(
            collapseRepeatedText(canonicalAssistantVisible),
          ).trim();
          if (displayText) {
            deps.writeAssistantMessage(displayText);
          } else {
            deps.emit({ type: "assistant-message", text: "" });
          }
          if (assistantText.hasThinking) {
            deps.emit({
              type: "thinking-block",
              content: assistantText.thinkContent,
            });
          }
        }
        deps.pushAssistantHistory(historyText, retryReasoning);
        deps.loop.interruptedVisible = "";
        deps.loop.interruptedReasoning = "";
        deps.loop.lowYieldResumptions = 0;
      };


      let nativeToolCalls: NativeToolCall[] = completion.toolCalls ?? [];
      syncNativeToolCallCards(
        {
          deferredToolCalls,
          callIds,
          allocateEventId: () => deps.nextToolEventId(),
          markPrinted: (eventId) => deps.alreadyPrintedIds.add(eventId),
          mcpRuntime: deps.mcpRuntime,
        },
        nativeToolCalls,
      );

      const markupProblem = nativeToolCalls.length ? undefined : namedToolProblem(assistantText.visible, deps.messages);
      if (nativeToolCalls.length) {
        call = firstNativeToolCall(nativeToolCalls, deps.mcpRuntime);
      } else if (!markupProblem) {
        call = parseToolCall(assistantText.visible, {
          strict: getConfig().parserStrict,
        });
        if (!call && assistantText.hasThinking) {
          call = parseToolCall(assistantText.thinkContent, {
            strict: getConfig().parserStrict, fromThinking: true,
          });
          if (call) {
            deps.writeNotice("info", "recovered tool call from thinking content");
          }
        }
      }
      if (call && !call.args?.__nativeParseError) {
        call = canonicalizeTurnCall(call, deps.mcpRuntime);
      }

      if (looksLikePromptLeak(assistantText.visible)) {
        if (call || nativeToolCalls.length) {
          deps.writeNotice(
            "warn",
            "suppressed tool call from apparent prompt leak",
          );
        }
        call = undefined;
        nativeToolCalls = [];
        deferredToolCalls.length = 0;
      }


      if (nativeToolCalls.length) {
        deps.counters.truncatedToolRetries += hasTruncatedNativeWrite(nativeToolCalls) ? 1 : 0;
        if (deps.counters.truncatedToolRetries <= 5) {
          const salvagedNative = await salvageTruncatedNativeWrite(
            {
              messages: deps.messages,
              toolsAttached,
              notify: deps.writeNotice,
              applySalvagedWrite: deps.applySalvagedWrite,
            },
            {
              nativeToolCalls,
              assistantVisible: assistantText.visible,
              assistantThinkContent: assistantText.thinkContent,
              hasThinking: assistantText.hasThinking,
              completion,
            },
          );
          if (salvagedNative) {
            nativeToolCalls = [];
            call = undefined;
            deferredToolCalls.length = 0;
            continue;
          }
        }
      }

      if (nativeToolCalls.length) {
        const unparseable = nativeToolCalls.filter((tc) =>
          Boolean(tc.args?._parseError),
        );
        if (unparseable.length > 0) {
          deps.loop.malformedNativeArgsRounds += 1;
          if (deps.loop.malformedNativeArgsRounds >= 2) {
            const names = [...new Set(unparseable.map((tc) => tc.name))].join(", ");
            for (const entry of deferredToolCalls) {
              if (!entry.shown || entry.call.name === "…") continue;
              deps.writeToolBlocked(
                entry.eventId,
                entry.call.name,
                "Native tool arguments were unusable again; nothing ran. Reissue as a fenced tool block.",
              );
            }
            markDegradedToolModel(deps.loop.provider, deps.loop.model);
            deps.writeNotice(
              "warn",
              "native tool arguments keep arriving unusable — switching this model to the text tool protocol for the rest of this turn",
            );
            commitAssistantRetry(assistantText.visible);
            deps.messages.push(
              deps.recoveryUserMessage(
                `Your native ${names || "tool"} call arguments were not usable, so nothing ran. ` +
                  "Do not repeat that call. Emit exactly one complete fenced ```tool block with valid JSON arguments now.",
              ),
            );
            nativeToolCalls = [];
            call = undefined;
            deferredToolCalls.length = 0;
            continue;
          }
        } else {
          deps.loop.malformedNativeArgsRounds = 0;
        }
      }


      const completionBudget = routeCompletionBudget({
        provider: deps.loop.provider,
        model: deps.loop.model,
        stepMaxTokens: deps.loop.stepMaxTokens,
      });
      const hitOutputLimit = outputBudgetExhausted({
        completion,
        completionBudget,
      });
      const incompleteNativeStream =
        nativeToolCalls.length === 0 && streamedNativeCallNames.size > 0;
      const outputLimitLooksLikeTool =
        incompleteNativeStream ||
        countToolFences(assistantText.visible) > 0 ||
        looksLikeTruncatedToolCall(assistantText.visible);
      if (hitOutputLimit && !call && !outputLimitLooksLikeTool) {
        const budgetState: OutputBudgetState = {
          truncatedBudgetRounds: deps.loop.truncatedBudgetRounds,
          continuationBudgetFloor: deps.loop.continuationBudgetFloor,
          interruptedVisible: deps.loop.interruptedVisible,
          interruptedReasoning: deps.loop.interruptedReasoning,
          lowYieldResumptions: deps.loop.lowYieldResumptions,
          visibleCommitted: deps.outputState.visibleCommitted,
        };
        const budgetDecision = handleOutputBudgetExhaustion(
          {
            messages: deps.messages,
            provider: deps.loop.provider,
            model: deps.loop.model,
            stepMaxTokens: deps.loop.stepMaxTokens,
            notify: deps.writeNotice,
            recoveryUserMessage: deps.recoveryUserMessage,
            pushAssistantHistory: (historyText) => {
              deps.outputState.visibleCommitted = budgetState.visibleCommitted;
              deps.pushAssistantHistory(historyText, retryReasoning);
            },
            commitAssistantRetry,
          },
          budgetState,
          {
            completion,
            assistantVisible: assistantText.visible,
            assistantThinkContent: assistantText.thinkContent,
            hasThinking: assistantText.hasThinking,
            canonicalVisible: canonicalAssistantVisible,
          },
          completionBudget,
        );
        deps.loop.truncatedBudgetRounds = budgetState.truncatedBudgetRounds;
        deps.loop.continuationBudgetFloor = budgetState.continuationBudgetFloor;
        deps.loop.interruptedVisible = budgetState.interruptedVisible;
        deps.loop.interruptedReasoning = budgetState.interruptedReasoning;
        deps.loop.lowYieldResumptions = budgetState.lowYieldResumptions;
        deps.outputState.visibleCommitted = budgetState.visibleCommitted;
        if (budgetDecision === "continue-round") continue;
        if (budgetDecision === "stop-partial") {
          return deps.finishTurn(
            "The model exhausted its output budget again after one preserved continuation. No visible answer was produced.",
            deps.loop.step + 1,
            "partial",
            ["Retry at a lower reasoning effort or choose a model with a larger output limit."],
            "The model exhausted the route's output budget twice without a visible answer.",
          );
        }
      }

      if (!canonicalAssistantVisible.trim() && !call) {
        if (incompleteNativeStream) {
          const reason =
            "The provider began this native tool call but never completed it. Nothing ran; reissue a complete call.";
          for (const deferred of deferredToolCalls) {
            if (!deferred.shown || deferred.call.name === "…") continue;
            deps.writeToolBlocked(deferred.eventId, deferred.call.name, reason);
          }
          markDegradedToolModel(deps.loop.provider, deps.loop.model);
          deps.writeNotice(
            "warn",
            "provider abandoned a native tool call — switching this model to the text tool protocol for the rest of this turn",
          );
        }
        const emptyState: EmptyResponseState = {
          emptyVisibleRetries: deps.loop.emptyVisibleRetries,
          interruptedReasoning: deps.loop.interruptedReasoning,
        };
        const emptyDecision = handleEmptyResponse(
          {
            messages: deps.messages,
            toolsAttached,
            planModeWithoutPlan: deps.isPlanMode && !deps.activePlan,
            maxRetries: deps.loop.provider === "kiro" ? 4 : undefined,
            notify: deps.writeNotice,
            commitAssistantRetry,
            recoveryUserMessage: deps.recoveryUserMessage,
          },
          emptyState,
          {
            assistantVisible: assistantText.visible,
            assistantThinkContent: assistantText.thinkContent,
            hasThinking: assistantText.hasThinking,
            incompleteNativeStream,
          },
        );
        deps.loop.emptyVisibleRetries = emptyState.emptyVisibleRetries;
        deps.loop.interruptedReasoning = emptyState.interruptedReasoning;
        if (emptyDecision === "continue-round") continue;
        return deps.finishTurn("Model returned an empty response after retries.", deps.loop.step + 1);
      } else {
        deps.loop.emptyVisibleRetries = 0;
        deps.loop.truncatedBudgetRounds = 0;
        deps.loop.continuationBudgetFloor = 0;
        deps.loop.interruptedReasoning = "";
      }


      let bareArgsOnly = false;
      recoveredFromBareJson = false;
      if (!call && !markupProblem) {
        const bare = recognizeBareToolJson(assistantText.visible);
        if (bare?.call) {
          call = bare.call;
          recoveredFromBareJson = true;
          deps.writeNotice(
            "info",
            "recovered an unfenced tool call from bare JSON",
          );
        } else if (bare?.argsOnly) {
          bareArgsOnly = true;
        }
      }
      if (!call && !markupProblem && assistantText.hasThinking) {
        const bareThink = recognizeBareToolJson(assistantText.thinkContent);
        if (bareThink?.call) {
          call = bareThink.call;
          recoveredFromBareJson = true;
          deps.writeNotice(
            "info",
            "recovered an unfenced tool call from thinking content",
          );
        } else if (bareThink?.argsOnly) {
          bareArgsOnly = true;
        }
      }
      if (!call) {
        if (await subagentInbox.beforeFinal(deps.options.signal, () => {
          deps.emit({ type: "status", text: "waiting for delegated work" });
        }, deps.steering)) {
          commitAssistantRetry(assistantText.visible);
          deps.counters.consecutiveModelOnlyRounds = 0;
          continue;
        }
        const answer = await resolveAnswerPath(deps, {
          assistantText,
          canonicalAssistantVisible,
          bareArgsOnly,
          markupProblem,
          toolsAttached,
          roundsRemain: iteration + 1 < deps.maxIterations,
          commitAssistantRetry,
        });
        if (answer.kind === "finished") return answer.outcome;
        continue;
      }

      const toolDisplayText = deps.loop.interruptedVisible
        ? canonicalAssistantVisible
        : assistantText.visible;
      const beforeTool = recoveredFromBareJson
        ? ""
        : nativeToolCalls.length
          ? stripToolCallSurfaces(toolDisplayText).trim()
          : textBeforeToolCall(toolDisplayText);
      if (beforeTool) {
        deps.writeAssistantMessage(beforeTool);
      } else {
        deps.emit({ type: "assistant-message", text: "" });
      }
      deps.loop.interruptedVisible = "";
      deps.loop.interruptedReasoning = "";
      deps.loop.lowYieldResumptions = 0;

      let bound = bindToolCalls({
        nativeToolCalls,
        visible: assistantText.visible,
        thinkContent: assistantText.thinkContent,
        primaryCall: call,
        mcpRuntime: deps.mcpRuntime,
      });

      const deferral = decidePlanCallDeferral(bound, deps.isPlanMode);
      let toRun = bound.slice(0, deferral.runCount);
      const deferReason = deferral.deferReason;
      if (deferral.notice) deps.writeNotice("info", deferral.notice);
      if (deferral.systemMessage) {
        deps.messages.push({ role: "system", content: deferral.systemMessage });
      }


      const reconciled = reconcileToolCallIds(bound, toRun, deps.messages);
      const historyNativeCalls = reconciled.historyNativeCalls;
      bound = reconciled.bound;
      toRun = reconciled.toRun;
      const allCalls = toRun.map((b) => b.call);
      const actionSequenceCalls = bound.map((entry) => {
        const candidate = entry.call;
        const stateKey = deps.probeStateKey(candidate);
        return {
          name: candidate.name,
          args: candidate.args,
          ...(stateKey ? { stateKey } : {}),
        };
      });
      const callToBound = new Map<ToolCall, BoundCall>(
        toRun.map((b) => [b.call, b]),
      );
      const runIds = new Set(toRun.map((b) => b.id));
      const sequenceDecision = deps.loopGuard.observeActionSequence(actionSequenceCalls);

      if (sequenceDecision.suppress) {
        const suppression = suppressRepeatedActionSequence(
          {
            messages: deps.messages,
            notify: deps.writeNotice,
            queuedEventId: (index) => deferredToolCalls[index]?.eventId,
            allocateEventId: () => deps.nextToolEventId(),
            writeToolCall: deps.writeToolCall,
            markPrinted: (eventId) => deps.alreadyPrintedIds.add(eventId),
            emitToolStart: (eventId) =>
              deps.emit({ type: "tool-start", id: eventId }),
            writeToolOutput: (eventId, chunk) =>
              deps.writeToolOutput(eventId, chunk),
            emitToolResult: deps.emitToolResult,
            priorObservation: (priorCall) =>
              deps.loopGuard.getPriorObservation(priorCall.name, priorCall.args),
            pushAssistantHistory: (text) =>
              deps.pushAssistantHistory(text, completion),
            upsertActionCycleRecovery: deps.upsertActionCycleRecovery,
            unreadResponderResults: () => deps.responderClaims.size > 0,
            currentSignature: () =>
              deps.loopGuard.currentActionSequenceSignature(),
          },
          {
            verdict: sequenceDecision,
            bound,
            runIds,
            deferReason,
            beforeTool,
            historyNativeCalls,
            completion,
            assistantThinkContent: assistantText.thinkContent,
            hasThinking: assistantText.hasThinking,
          },
        );
        if (suppression.kind === "stop") {
          deps.outcomeState.outcome.status = "partial";
          await saveOutcomeState(deps.outcomeState);
          deps.moveTurn("partial", "repeated identical action sequence");
          return deps.finishTurn(
            suppression.answer,
            deps.counters.productiveSteps,
            "partial",
            suppression.remainingCriteria,
            suppression.reason,
            undefined,
            suppression.loopGuardStop,
          );
        }
        continue;
      }

      if (sequenceDecision.warn && sequenceDecision.warnMessage) {
        deps.writeNotice("warn", sequenceDecision.warnMessage);
        deps.messages.push(
          deps.recoveryUserMessage(sequenceDecision.warnMessage),
        );
      }

      publishToolCards(deps, streamSession, allCalls);

      if (historyNativeCalls.length) {
        appendAssistantWithTools(
          deps.messages,
          beforeTool ?? "",
          historyNativeCalls,
          completion.reasoningBlock ??
            (assistantText.hasThinking && assistantText.thinkContent
              ? { text: assistantText.thinkContent }
              : undefined),
          completion.reasoningArtifacts,
          completion.responsesReplay,
        );
      } else {
        const standardizedContent =
          (beforeTool ? beforeTool.trim() + "\n\n" : "") +
          allCalls
            .map((c) => `\`\`\`tool\n${JSON.stringify(c)}\n\`\`\``)
            .join("\n\n");
        deps.pushAssistantHistory(
          standardizedContent,
          completion,
          allCalls.length > 0,
        );
      }


      const scopeForBatch = await loadScopeForSession(deps.session.sessionId).catch(
        () => undefined,
      );

      const permissions = getConfig().permissions;
      const laneFor = (c: ToolCall) => {
        if (c.name === TURN_END_TOOL_NAME) return false;
        if (deps.mcpRuntime?.isParallelSafe(c.name)) return true;
        if (c.name === "subagent.start" || c.name === "shell.jobs" || c.name === "shell.tail") return true;
        return batchLane(c, callToBound.get(c), scopeForBatch, permissions);
      };
      const PARALLEL_LIMIT = 8;

      const round = createRoundState(
        Boolean(deps.activePlan && deps.activePlan.tasks.length > 0),
        allCalls.length,
      );

      const planRemindedAt = new Set<number>();
      const toolResultRecorder = createToolResultRecorder({
        messages: deps.messages,
        useNativeToolHistory: historyNativeCalls.length > 0,
        deferredPostToolMessages: deps.deferredPostToolMessages,
        seenHashes: deps.toolResultHashes,
        sourceScope: getActiveProjectRoot() ?? safeCwd(),
        remindedAt: planRemindedAt,
        writeNotice: deps.writeNotice,
        identity: deps.identity,
      });

      const record = createRoundRecorder({
        round,
        counters: deps.counters,
        evidenceFlags: deps.evidenceFlags,
        isPlanMode: deps.isPlanMode,
        pentestTurn: deps.identity === "hacker" && (deps.pentestLike || deps.pentestSession),
        planApproved: () => deps.session.planApproved.value,
        approvePlan: () => {
          deps.session.planApproved.value = true;
        },
        priorObservation: (priorCall) =>
          deps.loopGuard.getPriorObservation(priorCall.name, priorCall.args),
        projectRoot: getActiveProjectRoot,
        kindHint: () =>
          deps.identity === "hacker" && (deps.activePlan?.kind === "pentest" || deps.pentestLikeTurn)
            ? "pentest"
            : deps.activePlan?.kind === "coding"
              ? "coding"
              : "general",
        recordHistory: (entry) => toolResultRecorder.record(entry),
        onPlanCreated: (planKind) => {
          deps.loop.codingSession = codingSessionFromContext({ buildLike: deps.buildLike, planKind });
        },
      });
      const recordResult = (boundCall: BoundCall, res: RecordedToolResult, uiId: string): void => {
        if (res.skipped) {
          deps.writeToolBlocked(uiId, boundCall.call.name, res.contextOutput);
          deps.emitToolResult(uiId, res.result, res.contextOutput);
        }
        record(boundCall.id, res);
      };

      const replayExecutedOccurrence = (
        bc: BoundCall,
        uiId: string,
      ): ReplayedOccurrence | undefined =>
        deps.wireOccurrences.replay(bc.wireId, bc.call, uiId);
      const rememberExecutedOccurrence = (
        bc: BoundCall,
        res: {
          call: ToolCall;
          result: ToolResult;
          contextOutput: string;
          ok: boolean;
          aborted?: boolean | undefined;
          suppressedRepeat?: boolean | undefined;
        },
      ): void => deps.wireOccurrences.remember(bc.wireId, bc.call, res);

      const groups = groupToolCallsForExecution(
        allCalls,
        laneFor,
        PARALLEL_LIMIT,
      );
      await executeToolGroups(
        {
          round,
          isCancelled: () => deps.options.signal?.aborted === true,
          boundFor: (groupCall) => callToBound.get(groupCall),
          eventIdFor: (bound) => callIds[bound.index]!,
          replay: replayExecutedOccurrence,
          execute: (groupCall, uiId) =>
            deps.executeSingleTool(
              groupCall,
              uiId,
              deps.options.signal || new AbortController().signal,
            ),
          record: recordResult,
          remember: rememberExecutedOccurrence,
        },
        groups,
      );
      deps.wireOccurrences.settleRound();

      settleUnrunCalls(
        {
          round,
          messages: deps.messages,
          useNativeHistory: historyNativeCalls.length > 0,
          eventIdFor: (index) => callIds[index]!,
          wasPrinted: (uiId) => deps.alreadyPrintedIds.has(uiId),
          emitToolResult: deps.emitToolResult,
        },
        toRun,
      );

      const closeoutState = { consecutiveSynthesizedRounds: deps.loop.consecutiveSynthesizedRounds };
      const closeout = await closeOutRound(
        {
          messages: deps.messages,
          recordedNativeIds: round.recordedNativeIds,
          historyNativeCalls,
          deferReason,
          priorObservation: (priorCall) =>
            deps.loopGuard.getPriorObservation(priorCall.name, priorCall.args),
          completeActionSequence: (eligible, outcome) =>
            deps.loopGuard.completeActionSequence(
              actionSequenceCalls,
              eligible,
              outcome,
            ),
          currentSignature: () => deps.loopGuard.currentActionSequenceSignature(),
          drainResponderLedger: () =>
            deps.deferredResponderLedgerNotifications.splice(0),
          refreshInstructions: async () => {
            deps.evidenceFlags.instructionsChangedThisRound = false;
            await deps.refreshAgentInstructions();
          },
          refreshSessionState: deps.refreshSessionState,
          recoveryUserMessage: deps.recoveryUserMessage,
          drainDeferredMessages: () => deps.deferredPostToolMessages.splice(0),
        },
        closeoutState,
        {
          bound,
          runIds,
          outcomes: round.actionSequenceOutcomes,
          sequenceEligible: round.actionSequenceEligible,
          executedCount: round.actionSequenceExecuted,
          plannedCount: allCalls.length,
          runCount: toRun.length,
          suppressedCount: round.roundSuppressedCount,
          aborted: round.aborted,
          awaitingPlanApproval: round.awaitingPlanApproval,
          instructionsChanged: deps.evidenceFlags.instructionsChangedThisRound,
          pendingSessionStatePlan: deps.toolState.pendingSessionStatePlan,
          responderWakeTurn: deps.responderWakeTurn,
          unreadResponderResults: deps.responderClaims.size > 0,
          calledResponderRead: allCalls.some(
            (candidate) =>
              candidate.name === "job.read",
          ),
        },
      );
      deps.loop.consecutiveSynthesizedRounds = closeoutState.consecutiveSynthesizedRounds;
      if (closeout.kind === "stop") {
        deps.outcomeState.outcome.status = "partial";
        await saveOutcomeState(deps.outcomeState);
        deps.moveTurn("partial", "repeated identical action cycle");
        return deps.finishTurn(
          closeout.answer,
          deps.counters.productiveSteps,
          "partial",
          closeout.remainingCriteria,
          closeout.reason,
          undefined,
          closeout.loopGuardStop,
        );
      }

      if (round.awaitingPlanApproval) {
        deps.loop.pendingCalls = [];
        deps.outcomeState.outcome.status = "partial";
        await saveOutcomeState(deps.outcomeState);
        deps.moveTurn("partial", "draft plan awaits approval");
        return deps.finishTurn(
          "",
          deps.counters.productiveSteps,
          "partial",
          ["Approve or revise the draft plan before implementation."],
        );
      }

      if (round.aborted) {
        deps.loop.lastAnswer = "";
        deps.outcomeState.outcome.status = "aborted";
        await saveOutcomeState(deps.outcomeState);
        deps.moveTurn("aborted", "turn aborted");
        deps.writeAbort();
        return deps.finishTurn(deps.loop.lastAnswer, deps.counters.productiveSteps, "aborted");
      }

      if (round.turnEnd) {
        if (!round.siblingFailed) {
          const emittedText = beforeTool.trim();
          const finalText = emittedText || turnEndFallbackText(round.turnEnd);
          return finishWithAnswer(deps, {
            answer: finalText,
            displayAnswer: finalText,
            turnEnd: round.turnEnd,
            ...(emittedText ? { alreadyEmitted: true } : {}),
          });
        }
        deps.messages.push(
          deps.recoveryUserMessage(
            `${TURN_END_TOOL_NAME} was deferred because a sibling tool call in the same response failed or was skipped. Resolve that failure and continue, or retry ${TURN_END_TOOL_NAME} once clean.`,
          ),
        );
      }

      await deps.maybeAutoCompact("post-tool-token-budget");

      if (deps.options.onMessages) {
        try {
          deps.options.onMessages(buildTurnHistory(deps.liveMessages(), deps.loop.lastAnswer));
        } catch {
        }
      }
    }
  }


  const richSummary = await buildRichStopSummary(
    deps.messages,
    deps.session,
    deps.counters.productiveSteps,
  );
  deps.loop.lastAnswer = richSummary;
  deps.outcomeState.outcome.status = "paused_budget";
  await saveOutcomeState(deps.outcomeState);
  deps.moveTurn("paused_budget", "emergency iteration ceiling reached");
  return deps.finishTurn(
    deps.loop.lastAnswer,
    deps.counters.productiveSteps,
    "paused_budget",
    ["Continue unfinished work in a subsequent turn."],
    "The emergency iteration ceiling was reached.",
  );
};

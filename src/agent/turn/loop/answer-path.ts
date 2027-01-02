import { auditLog } from "../../../store/logs.js";
import { loadSessionPlan } from "../../session-plan.js";
import { saveOutcomeState } from "../../outcomes.js";
import { collapseRepeatedText, stripSentinelTokens } from "../../tool-call-parser.js";
import { resolveFinalOutcome } from "../../turn/loop/final-outcome.js";
import { requiresHackerTurnEnd, type TurnEndSummary } from "../../turn-end.js";
import { isHackerOrchestrationActive } from "../../subagents/hacker-types.js";
import { evaluateOrchestratorGate } from "../../subagents/hacker-orchestrator-gate.js";
import { getConfig, isHackerOrchestrationFeatureEnabled } from "../../../store/config.js";
import { handleModelOnlyRound, type ModelOnlyRoundDecision } from "./model-only-rounds.js";
import { recoverMissingToolCall } from "../../turn/loop/tool-call-recovery.js";
import type { TurnOutcome } from "../../turn-outcome.js";
import type { TurnLoopDeps } from "./deps.js";

export type AnswerPathResult =
  | { readonly kind: "continue" }
  | { readonly kind: "finished"; readonly outcome: TurnOutcome };

const finished = (outcome: TurnOutcome): AnswerPathResult => ({
  kind: "finished",
  outcome,
});

export interface AnswerPathInput {
  readonly assistantText: {
    visible: string;
    thinkContent: string;
    hasThinking: boolean;
  };
  readonly canonicalAssistantVisible: string;
  readonly bareArgsOnly: boolean;
  readonly markupProblem?: string | undefined;
  readonly toolsAttached: boolean;
  readonly roundsRemain: boolean;
  readonly commitAssistantRetry: (historyText: string) => void;
}

function recoverToolCall(deps: TurnLoopDeps, input: AnswerPathInput, visible: string) {
  return recoverMissingToolCall(
    {
      messages: deps.messages,
      toolsAttached: input.toolsAttached,
      notify: deps.writeNotice,
      commitAssistantRetry: input.commitAssistantRetry,
      recoveryUserMessage: deps.recoveryUserMessage,
      applySalvagedWrite: deps.applySalvagedWrite,
    },
    deps.counters,
    { visible, thinking: input.assistantText.thinkContent, bareArgsOnly: input.bareArgsOnly, markupProblem: input.markupProblem },
  );
}

function orchestrationEndGate(deps: TurnLoopDeps, orchestrationActive: boolean) {
  const summary = orchestrationActive ? deps.session.subagents?.orchestrationSummary() : undefined;
  if (!summary) return { waitingOnChildren: false, nudge: undefined };
  const waitingOnChildren = summary.liveChildren > 0 && !summary.activeReviewKey && summary.queuedReviews === 0;
  const gate = evaluateOrchestratorGate({
    ...summary,
    informationalQuery: deps.informationalQuery || deps.idleOrSocialPrompt,
    userAborted: deps.options.signal?.aborted === true,
    nudgesUsed: deps.counters.orchestratorNudges,
  });
  return { waitingOnChildren, nudge: gate.allowEnd ? undefined : gate.nudge };
}

async function checkTurnIntent(deps: TurnLoopDeps, input: AnswerPathInput, visible: string) {
  const { consecutiveModelOnlyRounds, turnEndReminders } = deps.counters;
  const orchestrationActive = isHackerOrchestrationActive({
    identity: deps.identity,
    mode: deps.options.mode ?? "agent",
    isPlanMode: deps.isPlanMode,
    orchestrationEnabled: deps.session.subagents?.enabled === true,
    featureEnabled: isHackerOrchestrationFeatureEnabled(getConfig()),
  });
  const requireTurnEnd = requiresHackerTurnEnd({
    identity: deps.identity,
    isPlanMode: deps.isPlanMode,
    mode: deps.options.mode,
    orchestrationActive,
    informationalQuery: deps.informationalQuery,
    idleOrSocialPrompt: deps.idleOrSocialPrompt,
    narrowNmapOperation: deps.narrowNmapOperation,
    pentestLikeTurn: deps.pentestLikeTurn,
    pentestSession: deps.pentestSession,
    prompt: deps.prompt,
    messages: deps.messages,
  });
  const endGate = orchestrationEndGate(deps, orchestrationActive);
  return handleModelOnlyRound(
    {
      messages: deps.messages,
      provider: deps.loop.provider,
      model: deps.loop.model,
      toolsAttached: input.toolsAttached,
      notify: deps.writeNotice,
      commitAssistantRetry: input.commitAssistantRetry,
      recoveryUserMessage: deps.recoveryUserMessage,
      unreadResponderIds: () => deps.responderClaims.ids(),
      acceptDeliveredResponderResults: () => deps.responderClaims.acceptDelivered(),
    },
    {
      assistantVisible: visible,
      consecutiveModelOnlyRounds,
      plan: deps.responderClaims.size ? await loadSessionPlan(deps.session) : undefined,
      requireTurnEnd: endGate.waitingOnChildren ? false : requireTurnEnd,
      turnEndReminders,
      onTurnEndReminder: () => {
        deps.counters.turnEndReminders += 1;
      },
      orchestratorNudge: endGate.nudge,
      onOrchestratorNudge: () => {
        deps.counters.orchestratorNudges += 1;
      },
    },
  );
}

async function reviewReply(deps: TurnLoopDeps, input: AnswerPathInput): Promise<ModelOnlyRoundDecision> {
  const { visible } = input.assistantText;
  const recovery = await recoverToolCall(deps, input, visible);
  if (recovery === "retry") return { kind: "continue-round" };
  if (recovery === "exhausted") return {
    kind: "stop",
    answer: "The model repeatedly returned incomplete tool arguments. Nothing ran from those attempts.",
    reason: "Tool call recovery failed after three retries.",
    remainingCriteria: ["Retry with a complete named tool call."],
  };
  return checkTurnIntent(deps, input, visible);
}

export const resolveAnswerPath = async (
  deps: TurnLoopDeps,
  input: AnswerPathInput,
): Promise<AnswerPathResult> => {
  const { productiveSteps } = deps.counters;
  deps.counters.consecutiveModelOnlyRounds += 1;
  const cleaned = collapseRepeatedText(stripSentinelTokens(input.canonicalAssistantVisible));
  const modelOnly = await reviewReply(deps, input);
  if (modelOnly.kind === "continue-round") return { kind: "continue" };
  if (modelOnly.kind === "stop") {
    deps.outcomeState.outcome.status = "partial";
    await saveOutcomeState(deps.outcomeState);
    deps.moveTurn("partial", modelOnly.reason);
    return finished(deps.finishTurn(
      modelOnly.answer, productiveSteps, "partial", modelOnly.remainingCriteria, modelOnly.reason,
    ));
  }
  return finished(await finishWithAnswer(deps, { answer: cleaned, displayAnswer: cleaned }));
};

export const finishWithAnswer = async (
  deps: TurnLoopDeps,
  input: {
    readonly answer: string;
    readonly displayAnswer: string;
    readonly alreadyEmitted?: boolean | undefined;
    readonly turnEnd?: TurnEndSummary | undefined;
  },
): Promise<TurnOutcome> => {
  const finalOutcome = await resolveFinalOutcome(
    {
      outcomeState: deps.outcomeState,
      planApproved: deps.session.planApproved.value,
      loadPlan: () =>
        loadSessionPlan(deps.session),
      saveOutcomeState,
    },
    input.answer,
  );
  const outcomeStatus = finalOutcome.status;
  const remainingCriteria = finalOutcome.remainingCriteria;
  deps.moveTurn("verifying", "evaluating current criterion-linked evidence");
  deps.moveTurn(outcomeStatus, `turn completed with ${outcomeStatus} evidence status`);
  await auditLog("agent.final", {
    provider: deps.loop.provider,
    model: deps.loop.model,
    steps: deps.loop.step + 1,
    outcomeStatus,
    remainingCriteria,
  });
  deps.loop.lastAnswer = input.answer;
  return deps.finishTurn(
    deps.loop.lastAnswer,
    deps.loop.step + 1,
    outcomeStatus,
    remainingCriteria,
    finalOutcome.reason,
    input.displayAnswer,
    undefined,
    input.alreadyEmitted,
    input.turnEnd,
  );
};

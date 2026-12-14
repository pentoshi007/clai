import { auditLog } from "../../../store/logs.js";
import { readTurnEndMarkup } from "../../parser/assistant-markup.js";
import { detachedHeredocStart } from "../../parser/detached-arguments.js";
import { loadPlan } from "../../../store/plan.js";
import { saveOutcomeState } from "../../outcomes.js";
import { collapseRepeatedText, stripSentinelTokens } from "../../tool-call-parser.js";
import { resolveFinalOutcome } from "../../turn/loop/final-outcome.js";
import { handleModelOnlyRound, type ModelOnlyRoundDecision } from "./model-only-rounds.js";
import { recoverMissingToolCall } from "../../turn/loop/tool-call-recovery.js";
import {
  declaredFinalAnswer,
  isTurnEndChecked,
  isTurnEndDeclared,
  recordTurnEndCheck,
  TURN_END_FINAL_MESSAGE_REQUEST,
} from "../turn-completion.js";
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
    { visible, thinking: input.assistantText.thinkContent, bareArgsOnly: input.bareArgsOnly },
  );
}

async function checkTurnIntent(deps: TurnLoopDeps, input: AnswerPathInput, visible: string) {
  const { completion, productiveSteps, consecutiveModelOnlyRounds } = deps.counters;
  return handleModelOnlyRound(
    {
      messages: deps.messages,
      provider: deps.loop.provider,
      model: deps.loop.model,
      toolsAttached: input.toolsAttached,
      canDeclareTurnEnd: input.roundsRemain && (input.toolsAttached || !deps.nativeToolsActive()),
      notify: deps.writeNotice,
      commitAssistantRetry: input.commitAssistantRetry,
      recoveryUserMessage: deps.recoveryUserMessage,
      unreadResponderIds: () => deps.responderClaims.ids(),
      awaitingResponderWake: deps.awaitingResponderWake,
    },
    {
      assistantVisible: visible,
      turnEndDeclared: isTurnEndDeclared(completion, productiveSteps),
      turnEndChecked: isTurnEndChecked(completion, productiveSteps),
      consecutiveModelOnlyRounds,
      plan: deps.responderClaims.size ? await loadPlan(deps.session.sessionId) : undefined,
    },
  );
}

function requestMissingReply(
  deps: TurnLoopDeps, input: AnswerPathInput, reason: TurnOutcome["turnEndReason"], reply: string,
): boolean {
  if (!reason) return false;
  const { completion, productiveSteps } = deps.counters;
  const requested = isTurnEndDeclared(completion, productiveSteps);
  completion.declaredAtStep = productiveSteps;
  completion.declaredReason = reason;
  if (reply || requested || !input.roundsRemain || isTurnEndChecked(completion, productiveSteps)) return false;
  input.commitAssistantRetry(input.assistantText.visible);
  deps.messages.push(deps.recoveryUserMessage(TURN_END_FINAL_MESSAGE_REQUEST));
  return true;
}

async function reviewReply(deps: TurnLoopDeps, input: AnswerPathInput, cleaned: string): Promise<ModelOnlyRoundDecision> {
  const { visible } = input.assistantText;
  const end = readTurnEndMarkup(visible.slice(0, detachedHeredocStart(visible)));
  if (end?.reason) {
    if (requestMissingReply(deps, input, end.reason, cleaned)) return { kind: "continue-round" };
    return checkTurnIntent(deps, input, cleaned);
  }
  const recovery = await recoverToolCall(deps, input, visible);
  if (recovery === "retry") return { kind: "continue-round" };
  if (recovery === "exhausted") return {
    kind: "stop",
    answer: "The model repeatedly returned incomplete tool arguments. Nothing ran from those attempts.",
    reason: "Tool call recovery failed after three retries.",
    remainingCriteria: ["Retry with a complete named tool call."],
  };
  return checkTurnIntent(deps, input, end ? cleaned : visible);
}

export const resolveAnswerPath = async (
  deps: TurnLoopDeps,
  input: AnswerPathInput,
): Promise<AnswerPathResult> => {
  const { completion, productiveSteps } = deps.counters;
  deps.counters.consecutiveModelOnlyRounds += 1;
  const cleaned = collapseRepeatedText(stripSentinelTokens(input.canonicalAssistantVisible));
  const modelOnly = await reviewReply(deps, input, cleaned);
  if (modelOnly.kind === "continue-round") return { kind: "continue" };
  if (modelOnly.kind === "turn-end-check") {
    recordTurnEndCheck(completion, productiveSteps, cleaned);
    await auditLog("agent.turn_end_check", {
      provider: deps.loop.provider, model: deps.loop.model, productiveSteps,
    });
    return { kind: "continue" };
  }
  if (modelOnly.kind === "stop") {
    deps.outcomeState.outcome.status = "partial";
    await saveOutcomeState(deps.outcomeState);
    deps.moveTurn("partial", modelOnly.reason);
    return finished(deps.finishTurn(
      modelOnly.answer, productiveSteps, "partial", modelOnly.remainingCriteria, modelOnly.reason,
    ));
  }

  return finished(await finishWithAnswer(deps, {
    answer: declaredFinalAnswer(completion, cleaned, productiveSteps),
    displayAnswer: cleaned,
    turnEndReason: isTurnEndDeclared(completion, productiveSteps) ? completion.declaredReason : undefined,
  }));
};

export const finishWithAnswer = async (
  deps: TurnLoopDeps,
  input: {
    readonly answer: string;
    readonly displayAnswer: string;
    readonly turnEndReason: TurnOutcome["turnEndReason"];
  },
): Promise<TurnOutcome> => {
  const finalOutcome = await resolveFinalOutcome(
    {
      outcomeState: deps.outcomeState,
      planApproved: deps.session.planApproved.value,
      loadPlan: () =>
        loadPlan(deps.session.sessionId),
      saveOutcomeState,
    },
    input.answer,
    input.turnEndReason,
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
    turnEndReason: input.turnEndReason,
  });
  deps.loop.lastAnswer = input.answer;
  const { completion } = deps.counters;
  const alreadyShown = isTurnEndChecked(completion, deps.loop.step) && input.displayAnswer === completion.checkedReply;
  return deps.finishTurn(
    deps.loop.lastAnswer,
    deps.loop.step + 1,
    outcomeStatus,
    remainingCriteria,
    finalOutcome.reason,
    alreadyShown ? "" : input.displayAnswer,
    input.turnEndReason,
  );
};

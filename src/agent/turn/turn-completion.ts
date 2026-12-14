import type { TurnEndReason } from "../../tools/turn-end.js";

export interface TurnCompletionState {
  declaredAtStep: number | undefined;
  checkedAtStep: number | undefined;
  checkedReply: string;
  declaredReason: TurnEndReason | undefined;
}

export const createTurnCompletionState = (): TurnCompletionState => ({
  declaredAtStep: undefined,
  checkedAtStep: undefined,
  checkedReply: "",
  declaredReason: undefined,
});

export const isTurnEndDeclared = (
  state: TurnCompletionState,
  productiveSteps: number,
): boolean => state.declaredAtStep === productiveSteps;

export const isTurnEndChecked = (
  state: TurnCompletionState,
  productiveSteps: number,
): boolean => state.checkedAtStep === productiveSteps;

export const recordTurnEndCheck = (
  state: TurnCompletionState,
  productiveSteps: number,
  reply: string,
): void => {
  state.checkedAtStep = productiveSteps;
  state.checkedReply = reply;
};

export const declaredFinalAnswer = (
  state: TurnCompletionState,
  visibleText: string,
  stepsBeforeDeclaration: number,
): string => {
  const visible = visibleText.trim();
  if (visible) return visible;
  return state.checkedAtStep === stepsBeforeDeclaration
    ? state.checkedReply.trim()
    : "";
};

export const TURN_END_CHECK_MESSAGE =
  "TURN END CHECK: Your last reply was shown without turn.end. Was that intentional? This is not user approval. " +
  "If you meant to pause, wait for input or confirmation, report a blocker, give an update, answer, finish, or the user told you to stop, call only turn.end with reason, no answer or repeated text. " +
  "Only if the stop was accidental, make the next intended tool call for the latest user message. Do not resume older work.";

export const TURN_END_FINAL_MESSAGE_REQUEST =
  "You declared turn.end without a message to the user. Write your final message to the user now, without tool calls.";

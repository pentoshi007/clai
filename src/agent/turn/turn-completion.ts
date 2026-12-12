export interface TurnCompletionState {
  declaredAtStep: number | undefined;
  checkedAtStep: number | undefined;
  checkedReply: string;
  finalMessageRequested: boolean;
}

export const createTurnCompletionState = (): TurnCompletionState => ({
  declaredAtStep: undefined,
  checkedAtStep: undefined,
  checkedReply: "",
  finalMessageRequested: false,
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
  "TURN END CHECK: There are signs of unfinished work for the latest user message. If you can proceed, make the next working tool call now. " +
  "If you finished, need the user's input or confirmation, are blocked, or the user told you to stop, send the final answer and turn.end together in this response.";

export const TURN_END_FINAL_MESSAGE_REQUEST =
  "You declared turn.end without a message to the user. Write your final message to the user now, without tool calls.";

import type { ToolCall } from "../../../types.js";
import { TURN_END_TOOL_NAME } from "../../../tools/turn-end.js";
import {
  declaredFinalAnswer,
  type TurnCompletionState,
} from "../turn-completion.js";

export const isTurnEndCall = (call: Pick<ToolCall, "name">): boolean =>
  call.name === TURN_END_TOOL_NAME;

export type DeclaredTurnEndDecision =
  | { readonly kind: "continue" }
  | { readonly kind: "request-final-message" }
  | {
      readonly kind: "finish";
      readonly answer: string;
      readonly reason: string | undefined;
    };

export interface DeclaredTurnEndInput {
  readonly declared: boolean;
  readonly calls: readonly ToolCall[];
  readonly outcomesNeedReview: boolean;
  readonly visibleText: string;
  readonly stepsBeforeRound: number;
  readonly productiveSteps: number;
  readonly unreadResponders: boolean;
}

export const declarationText = (calls: readonly ToolCall[], field: "reason" | "answer"): string => {
  for (let i = calls.length - 1; i >= 0; i--) {
    const call = calls[i]!;
    if (!isTurnEndCall(call)) continue;
    const value = call.args[field];
    return typeof value === "string" ? value.trim() : "";
  }
  return "";
};

export const resolveDeclaredTurnEnd = (
  state: TurnCompletionState,
  input: DeclaredTurnEndInput,
): DeclaredTurnEndDecision => {
  if (!input.declared || input.outcomesNeedReview || input.unreadResponders) {
    return { kind: "continue" };
  }
  state.declaredAtStep = input.productiveSteps;
  const answer = declaredFinalAnswer(
    state,
    input.visibleText,
    input.stepsBeforeRound,
  );
  if (!answer && !state.finalMessageRequested) {
    state.finalMessageRequested = true;
    return { kind: "request-final-message" };
  }
  return { kind: "finish", answer, reason: declarationText(input.calls, "reason") || undefined };
};

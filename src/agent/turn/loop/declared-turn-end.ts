import type { CompletionResult, ToolCall } from "../../../types.js";
import { parseToolCall } from "../../parser/parse-entry.js";
import { isTurnEndReason, TURN_END_TOOL_NAME } from "../../../tools/turn-end.js";
import {
  declaredFinalAnswer,
  isTurnEndDeclared,
  type TurnCompletionState,
} from "../turn-completion.js";

export const isTurnEndCall = (call: Pick<ToolCall, "name">): boolean =>
  call.name === TURN_END_TOOL_NAME;

export function withoutRepeatedHandoff(
  result: CompletionResult, state: TurnCompletionState, step: number,
): CompletionResult {
  if (state.checkedAtStep !== step || !state.checkedReply) return result;
  const text = result.text.trim();
  if (!text.startsWith(state.checkedReply)) return result;
  const rest = text.slice(state.checkedReply.length).trim();
  const calls = result.toolCalls;
  if (calls?.length) return !rest && calls.every(isTurnEndCall) ? { ...result, text: "" } : result;
  if (!rest.startsWith("```tool")) return result;
  return parseToolCall(rest)?.name === TURN_END_TOOL_NAME ? { ...result, text: rest } : result;
}

export type DeclaredTurnEndDecision =
  | { readonly kind: "continue" }
  | { readonly kind: "request-final-message" }
  | {
      readonly kind: "finish";
      readonly answer: string;
      readonly reason: TurnCompletionState["declaredReason"];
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
  const messageRequested = isTurnEndDeclared(state, input.stepsBeforeRound);
  state.declaredAtStep = input.productiveSteps;
  const reason = declarationText(input.calls, "reason");
  state.declaredReason = isTurnEndReason(reason) ? reason : undefined;
  const answer = declaredFinalAnswer(state, input.visibleText, input.stepsBeforeRound);
  if (!answer && !messageRequested) return { kind: "request-final-message" };
  return { kind: "finish", answer, reason: state.declaredReason };
};

import type { ChatMessage } from "../../types.js";
import type { LoopGuardStopInfo } from "../turn-outcome.js";
import type { TurnOutcome, TurnOutcomeStatus } from "../turn-outcome.js";
import {
  createTurnOutcome,
  normalizeTurnOutcomeInput,
  renderTurnOutcome,
} from "../turn-outcome.js";
import { buildTurnHistory } from "../tool-call-parser.js";
import type { TurnEndSummary } from "../turn-end.js";

export interface TurnFinalizerPorts {
  readonly settleResponderClaims: () => void;
  readonly releaseResponderClaims: () => void;
  readonly liveMessages: () => ChatMessage[];
  readonly diagnostics: () => boolean;
  readonly writeAssistantMessage: (text: string) => void;
  readonly emitEmptyAssistantMessage: () => void;
  readonly emitTurnEnd: (input: {
    outcome: TurnOutcome;
    finalAnswer: string;
    steps: number;
    turnEnd?: TurnEndSummary | undefined;
  }) => void;
  readonly onMessages: ((messages: ChatMessage[]) => void) | undefined;
  readonly onOutcome: ((outcome: TurnOutcome) => void) | undefined;
}

export interface TurnFinalizerInput {
  readonly answer: string;
  readonly steps: number;
  readonly status: TurnOutcomeStatus;
  readonly remainingCriteria: readonly string[];
  readonly reason: string | undefined;
  readonly displayAnswer: string | undefined;
  readonly loopGuardStop: LoopGuardStopInfo | undefined;
  readonly answerAlreadyEmitted?: boolean | undefined;
  readonly turnEnd?: TurnEndSummary | undefined;
}

export const finalizeTurn = (
  ports: TurnFinalizerPorts,
  input: TurnFinalizerInput,
): TurnOutcome => {
  if (input.status !== "aborted") ports.settleResponderClaims();
  ports.releaseResponderClaims();
  const outcome = createTurnOutcome(
    normalizeTurnOutcomeInput({
      status: input.status,
      answer: input.answer,
      steps: input.steps,
      remainingCriteria: input.remainingCriteria,
      reason: input.reason,
      ...(input.loopGuardStop ? { loopGuardStop: input.loopGuardStop } : {}),
    }),
  );
  const renderOptions = { diagnostics: ports.diagnostics() };
  const rendered = renderTurnOutcome(outcome, renderOptions);
  const displayRendered =
    input.displayAnswer === undefined
      ? rendered
      : renderTurnOutcome(
          { ...outcome, answer: input.displayAnswer },
          renderOptions,
        );
  if (!input.answerAlreadyEmitted) {
    if (displayRendered.trim()) {
      ports.writeAssistantMessage(displayRendered);
    } else {
      ports.emitEmptyAssistantMessage();
    }
  }
  if (ports.onMessages) {
    try {
      ports.onMessages(buildTurnHistory(ports.liveMessages(), input.answerAlreadyEmitted ? "" : displayRendered));
    } catch {
    }
  }
  ports.onOutcome?.(outcome);
  ports.emitTurnEnd({ outcome, finalAnswer: rendered, steps: input.steps, ...(input.turnEnd ? { turnEnd: input.turnEnd } : {}) });
  return outcome;
};

export const createTurnFinisher =
  (ports: TurnFinalizerPorts) =>
  (
    answer: string,
    steps: number,
    status: TurnOutcomeStatus = "succeeded",
    remainingCriteria: readonly string[] = [],
    reason?: string,
    displayAnswer?: string,
    loopGuardStop?: LoopGuardStopInfo,
    answerAlreadyEmitted?: boolean,
    turnEnd?: TurnEndSummary,
  ): TurnOutcome =>
    finalizeTurn(ports, {
      answer,
      steps,
      status,
      remainingCriteria,
      reason,
      displayAnswer,
      loopGuardStop,
      ...(answerAlreadyEmitted ? { answerAlreadyEmitted } : {}),
      ...(turnEnd ? { turnEnd } : {}),
    });

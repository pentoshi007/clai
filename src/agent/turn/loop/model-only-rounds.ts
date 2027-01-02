import type { ChatMessage, ProviderId } from "../../../types.js";
import type { SessionPlan } from "../../../store/plan.js";
import { foregroundRemaining } from "../../../store/plan.js";
import { markDegradedToolModel } from "../../../llm/tool-protocol.js";
import { MODEL_ONLY_REPAIR_LIMIT } from "../turn-counters.js";
import { reportsScopedFinish, TURN_END_MAX_REMINDERS, TURN_END_REMINDER_TEXT } from "../../turn-end.js";

export interface ModelOnlyRoundPorts {
  readonly messages: ChatMessage[];
  readonly provider: ProviderId;
  readonly model: string;
  readonly toolsAttached: boolean;
  readonly notify: (level: "info" | "warn", message: string) => void;
  readonly commitAssistantRetry: (text: string) => void;
  readonly recoveryUserMessage: (content: string) => ChatMessage;
  readonly unreadResponderIds: () => readonly string[];
  readonly acceptDeliveredResponderResults?: (() => readonly string[]) | undefined;
}

export interface ModelOnlyRoundInput {
  readonly assistantVisible: string;
  readonly consecutiveModelOnlyRounds: number;
  readonly plan: SessionPlan | undefined;
  readonly requireTurnEnd?: boolean | undefined;
  readonly turnEndReminders?: number | undefined;
  readonly onTurnEndReminder?: (() => void) | undefined;
  readonly orchestratorNudge?: string | undefined;
  readonly onOrchestratorNudge?: (() => void) | undefined;
}

export interface ModelOnlyStop {
  readonly kind: "stop";
  readonly answer: string;
  readonly remainingCriteria: string[];
  readonly reason: string;
}

export type ModelOnlyRoundDecision =
  | { readonly kind: "proceed" }
  | { readonly kind: "continue-round" }
  | ModelOnlyStop;

const STALLED_MESSAGE =
  "Stopped a repeated model-only retry cycle after the model returned no executable tool call. Completed work and transcript output were preserved.";

const NATIVE_FALLBACK_NUDGE =
  "Native tool calling did not produce an executable call. Continue now with exactly one complete fenced ```tool block. Do not repeat the prior narration.";

const unreadResponderNudge = (unread: readonly string[]): string =>
  `You have ${unread.length} delivered Responder result(s) that remain unread: ${unread.join(", ")}. ` +
  "If analysis is incomplete, call only the bounded evidence tool needed now. If each result has been analyzed and is satisfactory, you MUST call job.read with its jobId or exact notificationId before giving a final response. job.read does not require an active plan; do not create or update a plan merely to acknowledge a result.";

const requestResponderReview = (
  ports: ModelOnlyRoundPorts,
  input: ModelOnlyRoundInput,
  unread: readonly string[],
): ModelOnlyRoundDecision => {
  ports.commitAssistantRetry(input.assistantVisible);
  if (input.consecutiveModelOnlyRounds >= MODEL_ONLY_REPAIR_LIMIT) {
    const remaining = input.plan ? foregroundRemaining(input.plan) : [];
    return {
      kind: "stop",
      answer: STALLED_MESSAGE,
      remainingCriteria: [
        ...remaining.map(task => `[${task.id}] ${task.title}`),
        "Analyze and acknowledge each delivered Responder result.",
      ],
      reason: "The model returned six consecutive responses without executing a tool.",
    };
  }
  let reminder = unreadResponderNudge(unread);
  if (ports.toolsAttached && input.consecutiveModelOnlyRounds === 2) {
    markDegradedToolModel(ports.provider, ports.model);
    ports.notify("warn", "model repeatedly returned prose instead of a native tool call — switching this model to the text tool protocol for the rest of this turn");
    reminder += ` ${NATIVE_FALLBACK_NUDGE}`;
  }
  ports.messages.push(ports.recoveryUserMessage(reminder));
  return { kind: "continue-round" };
};

const requestTurnEndOrContinue = (
  ports: ModelOnlyRoundPorts,
  input: ModelOnlyRoundInput,
): ModelOnlyRoundDecision => {
  const reminders = input.turnEndReminders ?? 0;
  if (reportsScopedFinish(input.assistantVisible)) return { kind: "proceed" };
  if (reminders >= TURN_END_MAX_REMINDERS) {
    return {
      kind: "stop",
      answer: input.assistantVisible,
      remainingCriteria: ["Call turn.end with reason 1/2/3/4 when applicable, or continue remaining in-scope work."],
      reason: "Stopped without calling turn.end after repeated reminders.",
    };
  }
  ports.commitAssistantRetry(input.assistantVisible);
  input.onTurnEndReminder?.();
  ports.messages.push(ports.recoveryUserMessage(TURN_END_REMINDER_TEXT));
  return { kind: "continue-round" };
};

const unacceptedResponderIds = (ports: ModelOnlyRoundPorts): readonly string[] => {
  const unread = ports.unreadResponderIds();
  if (!unread.length || !ports.acceptDeliveredResponderResults) return unread;
  const accepted = new Set(ports.acceptDeliveredResponderResults());
  if (accepted.size) ports.notify("info", `marked ${accepted.size} delivered Responder result(s) read with this answer`);
  return unread.filter((id) => !accepted.has(id));
};

export const handleModelOnlyRound = (
  ports: ModelOnlyRoundPorts,
  input: ModelOnlyRoundInput,
): ModelOnlyRoundDecision => {
  const unread = unacceptedResponderIds(ports);
  if (unread.length) return requestResponderReview(ports, input, unread);
  if (!input.requireTurnEnd) return { kind: "proceed" };
  if (!input.orchestratorNudge) return requestTurnEndOrContinue(ports, input);
  ports.commitAssistantRetry(input.assistantVisible);
  input.onOrchestratorNudge?.();
  const reminder = `If you answered the question or completed the specific tasks requested, send the answer with turn.end({"reason":"4"}) and stop. Only if this work is part of the current request: ${input.orchestratorNudge}`;
  ports.messages.push(ports.recoveryUserMessage(reminder));
  return { kind: "continue-round" };
};

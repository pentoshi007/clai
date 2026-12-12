import type { ChatMessage, ProviderId } from "../../../types.js";
import type { SessionPlan } from "../../../store/plan.js";
import { foregroundRemaining } from "../../../store/plan.js";
import { markDegradedToolModel } from "../../../llm/tool-protocol.js";
import { TURN_END_CHECK_MESSAGE } from "../turn-completion.js";
import { MODEL_ONLY_REPAIR_LIMIT } from "../turn-counters.js";

export interface ModelOnlyRoundPorts {
  readonly messages: ChatMessage[];
  readonly provider: ProviderId;
  readonly model: string;
  readonly toolsAttached: boolean;
  readonly canDeclareTurnEnd: boolean;
  readonly operatorResume: boolean;
  readonly notify: (level: "info" | "warn", message: string) => void;
  readonly commitAssistantRetry: (text: string) => void;
  readonly recoveryUserMessage: (content: string) => ChatMessage;
  readonly writeAssistantMessage: (text: string) => void;
  readonly unreadResponderIds: () => readonly string[];
  readonly awaitingResponderWake: () => boolean;
}

export interface ModelOnlyRoundInput {
  readonly assistantVisible: string;
  readonly wantsAction: boolean;
  readonly turnEndDeclared: boolean;
  readonly turnEndChecked: boolean;
  readonly consecutiveModelOnlyRounds: number;
  readonly plan: SessionPlan | undefined;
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
  | { readonly kind: "turn-end-check" }
  | ModelOnlyStop;

const STALLED_MESSAGE =
  "Stopped a repeated model-only retry cycle after the model returned no executable tool call. Completed work and transcript output were preserved.";

const NATIVE_FALLBACK_NUDGE =
  "Native tool calling did not produce an executable call. Continue now with exactly one complete fenced ```tool block. Do not repeat the prior narration.";

const stallRemainingCriteria = (
  plan: SessionPlan | undefined,
  hasUnreadResponders: boolean,
): string[] => {
  const criteria = plan
    ? foregroundRemaining(plan).map((task) => `[${task.id}] ${task.title}`)
    : [];
  if (hasUnreadResponders) {
    criteria.push("Analyze and acknowledge each delivered Responder result.");
  }
  if (criteria.length === 0) {
    criteria.push("Continue the unfinished work with an executable tool call.");
  }
  return criteria;
};

const unreadResponderNudge = (unread: readonly string[]): string =>
  `You have ${unread.length} delivered Responder result(s) that remain unread: ${unread.join(", ")}. ` +
  "If analysis is incomplete, call only the bounded evidence tool needed now. If each result has been analyzed and is satisfactory, you MUST call job.read with its jobId or exact notificationId before giving a final response. job.read does not require an active plan; do not create or update a plan merely to acknowledge a result.";

const repairActionableRound = (
  ports: ModelOnlyRoundPorts,
  input: ModelOnlyRoundInput,
  hasUnread: boolean,
): ModelOnlyRoundDecision | undefined => {
  if (ports.toolsAttached && input.consecutiveModelOnlyRounds === 2) {
    markDegradedToolModel(ports.provider, ports.model);
    ports.commitAssistantRetry(input.assistantVisible);
    ports.notify(
      "warn",
      "model repeatedly returned prose instead of a native tool call — switching this model to the text tool protocol for the rest of this turn",
    );
    ports.messages.push(ports.recoveryUserMessage(NATIVE_FALLBACK_NUDGE));
    return { kind: "continue-round" };
  }
  if (input.consecutiveModelOnlyRounds < MODEL_ONLY_REPAIR_LIMIT) return;
  ports.commitAssistantRetry(input.assistantVisible);
  ports.writeAssistantMessage(STALLED_MESSAGE);
  return { kind: "stop", answer: STALLED_MESSAGE, remainingCriteria: stallRemainingCriteria(input.plan, hasUnread),
    reason: "The model returned six consecutive responses without executing a tool." };
};

export const handleModelOnlyRound = (
  ports: ModelOnlyRoundPorts,
  input: ModelOnlyRoundInput,
): ModelOnlyRoundDecision => {
  const unread = ports.unreadResponderIds();
  const hasUnread = unread.length > 0;
  if (!hasUnread && (input.turnEndDeclared || input.turnEndChecked)) return { kind: "proceed" };
  if (input.wantsAction || hasUnread) {
    const repair = repairActionableRound(ports, input, hasUnread);
    if (repair) return repair;
  }

  if (hasUnread) {
    ports.commitAssistantRetry(input.assistantVisible);
    ports.messages.push(ports.recoveryUserMessage(unreadResponderNudge(unread)));
    return { kind: "continue-round" };
  }

  if (!ports.canDeclareTurnEnd || ports.awaitingResponderWake()) return { kind: "proceed" };
  if (ports.operatorResume) {
    ports.commitAssistantRetry(input.assistantVisible);
    const reason = "The model stopped without turn.end during security testing. Resume manually if further work is needed.";
    ports.notify("info", reason);
    return { kind: "stop", answer: input.assistantVisible, reason, remainingCriteria: ["Review the last response before continuing."] };
  }
  if (!input.wantsAction) return { kind: "proceed" };
  ports.commitAssistantRetry(input.assistantVisible);
  ports.messages.push(ports.recoveryUserMessage(TURN_END_CHECK_MESSAGE));
  return { kind: "turn-end-check" };
};

import type { SessionPlan } from "../../../store/plan.js";
import type { TurnOutcomeStatus } from "../../turn-outcome.js";
import type { OutcomeEnvelope } from "../../outcomes.js";
import {
  recordAnswerEvidence,
  validateCriterionEvidence,
} from "../../outcomes.js";
import { foregroundRemaining, responderOpenTasks } from "../../../store/plan.js";

export interface FinalOutcomePorts {
  readonly outcomeState: OutcomeEnvelope;
  readonly planApproved: boolean;
  readonly loadPlan: () => Promise<SessionPlan | undefined>;
  readonly saveOutcomeState: (state: OutcomeEnvelope) => Promise<void>;
}

export interface FinalOutcome {
  readonly status: TurnOutcomeStatus;
  readonly remainingCriteria: string[];
  readonly reason: string | undefined;
}

const planRemainingCriteria = (
  plan: SessionPlan | undefined,
): { criteria: string[]; status: TurnOutcomeStatus | undefined } => {
  if (!plan) return { criteria: [], status: undefined };
  const unfinished = foregroundRemaining(plan);
  const failed = plan.tasks.filter(
    (task) => !task.responderOwned && task.state === "failed",
  );
  const criteria = [
    ...unfinished.map((task) => `[${task.id}] ${task.title}`),
    ...failed.map((task) => `[${task.id}] retry failed task: ${task.title}`),
    ...responderOpenTasks(plan).map(
      (task) => `[${task.id}] responder result awaiting analysis: ${task.title}`,
    ),
  ];
  if (failed.length > 0) return { criteria, status: "failed" };
  if (unfinished.length > 0) return { criteria, status: "partial" };
  return { criteria, status: undefined };
};

const reasonFor = (status: TurnOutcomeStatus): string | undefined => {
  if (status === "failed") return "One or more required plan tasks failed.";
  if (status === "partial") {
    return "Required outcome criteria remain unsupported by current evidence.";
  }
  return undefined;
};

function turnPause(reason: string | undefined): Pick<FinalOutcome, "status" | "reason"> | undefined {
  switch (reason) {
    case "needs_user_input": return { status: "blocked", reason: "Waiting for user input or confirmation." };
    case "blocked": return { status: "blocked", reason: "Work is blocked." };
    case "paused": return { status: "partial", reason: "Paused before continuing work." };
    case "stop_requested": return { status: "partial", reason: "Stopped at the user's request." };
  }
}

export const resolveFinalOutcome = async (
  ports: FinalOutcomePorts,
  answer: string,
  turnEndReason?: string,
): Promise<FinalOutcome> => {
  const plan = planRemainingCriteria(ports.planApproved ? await ports.loadPlan() : undefined);
  const pause = turnPause(turnEndReason);
  const { outcome, evidence } = ports.outcomeState;
  if (!pause) recordAnswerEvidence(ports.outcomeState, answer);
  const unsupported = outcome.criteria.filter(criterion =>
    criterion.required && !validateCriterionEvidence(criterion, evidence).ok,
  );
  const remainingCriteria = [...new Set([...plan.criteria, ...unsupported.map(criterion => criterion.statement)])];
  const status = pause?.status ?? plan.status ?? (remainingCriteria.length ? "partial" : "succeeded");
  outcome.status = status;
  await ports.saveOutcomeState(ports.outcomeState);
  return { status, remainingCriteria, reason: pause?.reason ?? reasonFor(status) };
};

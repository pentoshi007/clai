import type { PlanStatus, SessionPlan } from "../../../store/plan.js";
import {
  collapseRepeatedText,
  looksLikeActionNarration,
  looksLikeWebActionNarration,
  stripSentinelTokens,
} from "../../tool-call-parser.js";
import { validateCriterionEvidence, type OutcomeEnvelope } from "../../outcomes.js";

export interface CompletionAssessmentInput {
  readonly visible: string;
  readonly canonicalVisible: string;
  readonly livePlan: SessionPlan | undefined;
  readonly activePlanStatus: PlanStatus | undefined;
  readonly planApproved: boolean;
  readonly informationalQuery: boolean;
  readonly idleOrSocialPrompt: boolean;
  readonly buildLikeTurn: boolean;
  readonly outcomeState: OutcomeEnvelope;
}

export interface CompletionAssessment {
  readonly displayCleaned: string;
  readonly cleaned: string;
  readonly wantsAction: boolean;
}

function hasUnfinishedWork(input: CompletionAssessmentInput): boolean {
  if (input.informationalQuery) return false;
  const status = input.livePlan?.status ?? input.activePlanStatus;
  if (input.planApproved && (status === "in_progress" || status === "approved")) return true;
  if (!input.buildLikeTurn) return false;
  const { outcome, evidence } = input.outcomeState;
  return outcome.criteria.some((criterion) =>
    criterion.required && criterion.id !== "answer" && !validateCriterionEvidence(criterion, evidence).ok);
}

export const assessCompletion = (
  input: CompletionAssessmentInput,
): CompletionAssessment => {
  const displayCleaned = collapseRepeatedText(
    stripSentinelTokens(input.visible),
  );
  const cleaned = collapseRepeatedText(
    stripSentinelTokens(input.canonicalVisible),
  );
  const wantsAction = !input.idleOrSocialPrompt && (
    hasUnfinishedWork(input) || looksLikeWebActionNarration(cleaned) ||
    (!input.informationalQuery && looksLikeActionNarration(cleaned))
  );
  return { displayCleaned, cleaned, wantsAction };
};


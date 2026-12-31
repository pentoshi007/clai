import type { OrchestrationPhase } from "./hacker-types.js";

export const MAX_ORCHESTRATOR_NUDGES = 3;

export interface OrchestrationSummary {
  readonly phase: OrchestrationPhase;
  readonly activeReviewKey?: string | undefined;
  readonly queuedReviews: number;
  readonly liveChildren: number;
  readonly freeSlots: number;
  readonly freeTesterSlots?: number | undefined;
  readonly pendingPartitions: number;
  readonly unvalidatedFindings: number;
  readonly staleReports: number;
}

export interface OrchestratorGateInput extends OrchestrationSummary {
  readonly informationalQuery: boolean;
  readonly userAborted: boolean;
  readonly nudgesUsed: number;
}

export interface OrchestratorGateDecision {
  readonly allowEnd: boolean;
  readonly nudge?: string | undefined;
  readonly nudgesUsed: number;
}

const TERMINAL_PHASES: ReadonlySet<OrchestrationPhase> = new Set(["complete", "partial_blocked", "paused_by_user", "followup_qa"]);
const IDLE_PHASES: ReadonlySet<OrchestrationPhase> = new Set(["paused_by_user", "followup_qa"]);

function waitingForChildren(input: OrchestratorGateInput): boolean {
  return input.liveChildren > 0 && input.queuedReviews === 0 && !input.activeReviewKey;
}

function activeReviewNudge(input: OrchestratorGateInput): string {
  const key = input.activeReviewKey!;
  const separator = key.lastIndexOf(":");
  const detail = separator > 0 ? ` (pass id="${key.slice(0, separator)}" and attempt=${key.slice(separator + 1)})` : "";
  return `Call subagent.reviewDone or subagent.send for active review ${key}${detail} to unlock ${input.queuedReviews} queued report(s).`;
}

function queueOrRefillNudge(input: OrchestratorGateInput): string | undefined {
  if (input.activeReviewKey) return activeReviewNudge(input);
  if (input.queuedReviews > 0) return `Review ${input.queuedReviews} queued report(s) with subagent.read and release each with subagent.reviewDone or subagent.send.`;
  const refillSlots = input.freeTesterSlots ?? input.freeSlots;
  if (input.pendingPartitions > 0 && refillSlots > 0) {
    return `Dispatch the next disjoint partition with subagent.start (${refillSlots} tester slot(s) free, ${input.pendingPartitions} partition(s) queued).`;
  }
  return undefined;
}

function phaseNudge(input: OrchestratorGateInput): string | undefined {
  if (input.phase === "global_review") return "Launch hacker_reviewer for the global review of the completed testing work.";
  if (input.unvalidatedFindings > 0) return `Launch hacker_validator for ${input.unvalidatedFindings} unvalidated finding(s).`;
  if (input.staleReports > 0) return `Re-queue hacker_reporter for ${input.staleReports} stale report(s).`;
  if (input.phase === "recon" || input.phase === "recon_review") return "Continue recon to saturation or review the recon report before planning partitions.";
  if (input.phase === "validation_gate") return "Finish the validation gate: validate remaining candidates or advance to reporting.";
  if (input.phase === "reporting") return "Finish reporting: launch hacker_reporter for approved findings or confirm lint-clean bundles.";
  return undefined;
}

function openItem(input: OrchestratorGateInput): string | undefined {
  return queueOrRefillNudge(input) ?? phaseNudge(input);
}

function mayEndWithoutNudge(input: OrchestratorGateInput, reviewLocked: boolean): boolean {
  if (IDLE_PHASES.has(input.phase)) return true;
  if (reviewLocked) return false;
  return TERMINAL_PHASES.has(input.phase) || waitingForChildren(input);
}

export function evaluateOrchestratorGate(input: OrchestratorGateInput): OrchestratorGateDecision {
  if (input.informationalQuery || input.userAborted) return { allowEnd: true, nudgesUsed: input.nudgesUsed };
  const reviewLocked = Boolean(input.activeReviewKey) || input.queuedReviews > 0;
  if (mayEndWithoutNudge(input, reviewLocked)) return { allowEnd: true, nudgesUsed: input.nudgesUsed };
  if (input.nudgesUsed >= MAX_ORCHESTRATOR_NUDGES) return { allowEnd: true, nudgesUsed: input.nudgesUsed };
  const nudge = openItem(input);
  if (!nudge) return { allowEnd: true, nudgesUsed: input.nudgesUsed };
  return { allowEnd: false, nudge, nudgesUsed: input.nudgesUsed + 1 };
}

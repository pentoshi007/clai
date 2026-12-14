import type { ToolCall, ToolResult } from "../../../types.js";
import type { TurnEvidenceFlags } from "../evidence-flags.js";
import type { TurnCounters } from "../turn-counters.js";
import type { RoundState } from "./round-state.js";
import { completedOperationObservationDigest } from "../../outcomes.js";
import { applyToolEvidenceSignals } from "../evidence-flags.js";
import { readToolEvidenceSignals } from "../tool-evidence-signals.js";
import { resetToolRetryCounters } from "../turn-counters.js";
import { TURN_END_TOOL_NAME } from "../../../tools/turn-end.js";
import { RUNNER_META_TOOL_NAMES } from "../../../tools/definitions.js";
import { USER_ASK_TOOL_NAME } from "../../../tools/user-ask.js";

export interface RecordedToolResult {
  readonly call: ToolCall;
  readonly result: ToolResult;
  readonly contextOutput: string;
  readonly ok: boolean;
  readonly aborted?: boolean | undefined;
  readonly suppressedRepeat?: boolean | undefined;
  readonly blockOrCancel?: boolean | undefined;
  readonly skipped?: boolean;
}

export interface RoundRecorderPorts {
  readonly round: RoundState;
  readonly counters: TurnCounters;
  readonly evidenceFlags: TurnEvidenceFlags;
  readonly isPlanMode: boolean;
  readonly pentestTurn: boolean;
  readonly planApproved: () => boolean;
  readonly approvePlan: () => void;
  readonly priorObservation: (call: ToolCall) => string | undefined;
  readonly projectRoot: () => string | undefined;
  readonly kindHint: () => "pentest" | "coding" | "general";
  readonly recordHistory: (entry: {
    id: string;
    call: ToolCall;
    result: ToolResult;
    contextOutput: string;
    isPlanMode: boolean;
    planApproved: boolean;
    hasDraftPlan: boolean;
    productiveStep: number;
    kindHint: "pentest" | "coding" | "general";
  }) => void;
  readonly onPlanCreated: (kind: string | undefined) => void;
}

const sequenceOutcome = (
  ports: RoundRecorderPorts,
  res: RecordedToolResult,
): string => {
  const observation = res.suppressedRepeat
    ? (ports.priorObservation(res.call) ?? res.contextOutput)
    : (res.result.output ?? res.contextOutput);
  return JSON.stringify({
    ok: res.ok,
    exitCode: res.result.exitCode ?? null,
    digest: completedOperationObservationDigest(res.call.name, observation),
  });
};

const applyEvidence = (
  ports: RoundRecorderPorts,
  res: RecordedToolResult,
): void => {
  applyToolEvidenceSignals(
    ports.evidenceFlags,
    readToolEvidenceSignals({
      call: res.call,
      ok: res.ok,
      output: res.result.output ?? res.contextOutput ?? "",
      pentestTurn: ports.pentestTurn,
      activeProjectRoot: ports.projectRoot(),
    }),
  );
  if (res.call.name === "instructions.record" && res.ok) {
    ports.evidenceFlags.instructionsChangedThisRound = true;
  }
};

const applyPlanCreation = (
  ports: RoundRecorderPorts,
  res: RecordedToolResult,
): void => {
  if (res.call.name !== "plan.create" || !res.ok) return;
  ports.evidenceFlags.sawPlanCreateOk = true;
  if (ports.isPlanMode) ports.round.awaitingPlanApproval = true;
  else ports.approvePlan();
  ports.onPlanCreated(
    typeof res.call.args.kind === "string" ? res.call.args.kind : undefined,
  );
};

function recordAction(ports: RoundRecorderPorts, id: string, res: RecordedToolResult): void {
  const { round, counters } = ports;
  round.actionSequenceExecuted += 1;
  if (res.suppressedRepeat) round.roundSuppressedCount += 1;
  else counters.productiveSteps += 1;
  round.actionSequenceOutcomes.set(id, sequenceOutcome(ports, res));
  round.actionSequenceEligible &&= (res.ok || Boolean(res.suppressedRepeat)) && !res.blockOrCancel && !res.aborted;
  if (res.ok && res.call.name === "plan.create") round.planCreatedThisTurn = true;
  if (res.aborted) round.aborted = true;
  resetToolRetryCounters(counters);
}

export const createRoundRecorder =
  (ports: RoundRecorderPorts) =>
  (id: string, res: RecordedToolResult): void => {
    const { round, counters } = ports;
    counters.consecutiveModelOnlyRounds = 0;
    round.recordedNativeIds.add(id);
    if (res.skipped) round.actionSequenceEligible = false;
    else recordAction(ports, id, res);
    if (res.call.name === TURN_END_TOOL_NAME) {
      round.turnEndDeclared ||= res.ok;
    } else if (!res.ok || !RUNNER_META_TOOL_NAMES.has(res.call.name) || res.call.name === USER_ASK_TOOL_NAME) {
      round.outcomesNeedReview = true;
    }
    ports.recordHistory({
      id,
      call: res.call,
      result: res.result,
      contextOutput: res.contextOutput,
      isPlanMode: ports.isPlanMode,
      planApproved: ports.planApproved(),
      hasDraftPlan: round.planCreatedThisTurn,
      productiveStep: counters.productiveSteps,
      kindHint: ports.kindHint(),
    });
    if (res.skipped) return;
    applyEvidence(ports, res);
    applyPlanCreation(ports, res);
  };

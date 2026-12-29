import type { SubagentPause, SubagentRun } from "./types.js";

export const PAUSE_DECISION = "Decide now: subagent.stop with id and attempt if no more work is needed, or subagent.send with a short message naming only the remaining in-scope work. Do not poll or resend prior evidence.";
export const REQUESTED_PAUSE = "Paused on request. Continue with subagent.send or subagent.restart when the work should resume.";

const causes: Record<SubagentPause["reason"], string> = {
  requested: "paused on request",
  time: "time checkpoint",
  idle: "no worker output or progress for 30 minutes",
  tool_calls: "tool-call checkpoint",
  duplicate_reads: "repeated or failed reads without progress",
  invalid_replies: "no usable report or tool call after repair guidance",
};

export function pauseDescription(pause: SubagentPause): string {
  return `${causes[pause.reason]} · ${Math.floor(pause.elapsedMs / 1000)}s · ${pause.toolCalls} tool calls this slice`;
}

export function deliveryEvidence(run: Pick<SubagentRun, "report" | "lastKnownSummary" | "pause">): string | undefined {
  return run.pause ? undefined : run.report ?? run.lastKnownSummary?.report;
}

function validPage(offset: number, length: number | undefined, delivered: number, available: number): length is number {
  return Number.isSafeInteger(offset) && offset >= 0 && offset <= delivered && typeof length === "number"
    && Number.isSafeInteger(length) && length >= 0 && offset + length <= available;
}

export function acknowledgedDelivery(run: SubagentRun, offset?: number, length?: number) {
  const available = deliveryEvidence(run)?.length ?? 0;
  const delivered = run.deliveredReportChars ?? (run.resultAcknowledged ? available : 0);
  let next = available;
  if (offset !== undefined) {
    if (!validPage(offset, length, delivered, available)) return;
    next = Math.max(delivered, offset + length);
  }
  const acknowledged = next >= available;
  if (next === delivered && run.resultAcknowledged === acknowledged) return;
  return { resultAcknowledged: acknowledged, deliveredReportChars: next };
}

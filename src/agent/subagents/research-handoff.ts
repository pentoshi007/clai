import type { ResearchPause, SubagentRun } from "./types.js";

export const PAUSE_DECISION = "Decide now: subagent.stop with id and attempt if no more work is needed, or subagent.restart with id, attempt, action=followup and a short prompt naming only the remaining in-scope question. Ask for a prompt report; do not poll or resend prior evidence.";

const causes: Record<ResearchPause["reason"], string> = {
  time: "time checkpoint",
  tool_calls: "tool-call checkpoint",
  duplicate_reads: "only repeated reads after reuse guidance",
  invalid_replies: "no usable report or tool call after repair guidance",
};

export function pauseDescription(pause: ResearchPause): string {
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

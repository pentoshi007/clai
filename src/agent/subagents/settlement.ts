import { SUBAGENT_LIMITS } from "../../store/subagents.js";
import { ProviderError } from "../../llm/http.js";
import { classifyStreamFailure } from "../stream-recovery.js";
import { subagentReportStatus } from "./report.js";
import { pauseDescription } from "./handoff.js";
import type { SubagentPause, SubagentRun } from "./types.js";

type Settlement = Pick<SubagentRun, "status" | "report" | "pause" | "error" | "lastKnownSummary">;

export const CONTEXT_BUDGET_EXHAUSTED = "Incomplete report: request context budget exhausted";

export function rejectsSavedHistory(error: unknown): boolean {
  if (error instanceof ProviderError && [400, 413, 422].includes(error.status ?? 0)) return true;
  if (error instanceof Error && error.message === CONTEXT_BUDGET_EXHAUSTED) return true;
  const kind = classifyStreamFailure(error);
  return kind === "context-overflow" || kind === "content-policy";
}

export function workerSettlement(run: SubagentRun, outcome: string | SubagentPause | undefined, error: unknown): Settlement {
  if (error !== undefined) return { status: "error", error: error instanceof Error ? error.message : String(error) };
  if (typeof outcome === "string") return reportSettlement(run, outcome);
  if (outcome?.status === "paused") return { status: "paused", pause: outcome };
  return { status: "error", error: "Worker returned no report" };
}

export function abortedSettlement(run: SubagentRun, outcome: string | SubagentPause | undefined, reason: string): Settlement {
  if (typeof outcome !== "string" || !outcome.trim()) return { status: "stopped", error: reason };
  const status = subagentReportStatus(outcome, run.mode, run.role) ?? "completed";
  return { status: "stopped", report: outcome, lastKnownSummary: { attempt: run.attempt, status, report: outcome }, error: reason };
}

function reportSettlement(run: SubagentRun, report: string): Settlement {
  if (Buffer.byteLength(report) > SUBAGENT_LIMITS.report) return { status: "error", error: "Worker report exceeds the storage safety limit" };
  if (!report.trim()) return { status: "error", error: "Worker returned no report" };
  const validated = subagentReportStatus(report, run.mode, run.role);
  if (!validated && run.role) return { status: "partial", report, lastKnownSummary: { attempt: run.attempt, status: "partial", report } };
  if (!validated && /^Status:/i.test(report.trimStart())) return { status: "error", error: "Worker returned an invalid report" };
  const status = validated ?? "completed";
  return { status, report, lastKnownSummary: { attempt: run.attempt, status, report } };
}

export function settlementNotice(run: SubagentRun): string {
  const detail = run.pause ? pauseDescription(run.pause) : run.error;
  const lines = [`${run.status} · attempt ${run.attempt}`];
  if (detail) lines.push(detail);
  if (run.report) lines.push("", "## Report", run.report);
  return lines.join("\n");
}

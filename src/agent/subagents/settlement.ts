import { SUBAGENT_LIMITS } from "../../store/subagents.js";
import { subagentReportStatus } from "./report.js";
import { pauseDescription } from "./research-handoff.js";
import type { ResearchPause, SubagentRun } from "./types.js";

type Settlement = Pick<SubagentRun, "status" | "report" | "pause" | "error" | "lastKnownSummary">;

export function workerSettlement(run: SubagentRun, outcome: string | ResearchPause | undefined, error: unknown): Settlement {
  if (error !== undefined) return { status: "error", error: error instanceof Error ? error.message : String(error) };
  if (typeof outcome === "string") return reportSettlement(run, outcome);
  if (outcome?.status === "paused" && run.mode !== "implement") return { status: "paused", pause: outcome };
  return { status: "error", error: "Worker returned no report" };
}

function reportSettlement(run: SubagentRun, report: string): Settlement {
  if (Buffer.byteLength(report) > SUBAGENT_LIMITS.report) return { status: "error", error: "Worker report exceeds the storage safety limit" };
  if (!report.trim()) return { status: "error", error: "Worker returned no report" };
  const validated = subagentReportStatus(report, run.mode);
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

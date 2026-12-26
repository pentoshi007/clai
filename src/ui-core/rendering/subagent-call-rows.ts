import { graphemeSlice } from "./text-width.js";
import { sanitizeDisplayText } from "./sanitize-display.js";

/** Tools whose transcript card shows compact child rows instead of their raw JSON result. */
export function isSubagentCallTool(name: string): boolean {
  return name.startsWith("subagent.");
}

export type SubagentCallTone = "id" | "title" | "meta" | "ok" | "active" | "failed";

export interface SubagentCallSegment {
  readonly text: string;
  readonly tone: SubagentCallTone;
}

/** One `label: value` row, shaped like the `file: path` rows of fs.read. */
export interface SubagentCallRow {
  readonly label: string;
  readonly segments: readonly SubagentCallSegment[];
}

const EVIDENCE_HEADER = /^(READ-ONLY SUBAGENT EVIDENCE|SUBAGENT RESULT)\b[^\n]*\n?/;
const MAX_RUN_ROWS = 4;
const MAX_TEXT = 240;

function flat(value: unknown): string {
  if (typeof value !== "string") return "";
  const text = sanitizeDisplayText(value).replace(/\s+/g, " ").trim();
  return text.length > MAX_TEXT ? `${graphemeSlice(text, 0, MAX_TEXT - 1)}…` : text;
}

function statusTone(status: string): SubagentCallTone {
  if (status === "completed") return "ok";
  if (status === "running" || status === "stopping") return "active";
  if (status === "error" || status === "stopped") return "failed";
  return "meta";
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function runSegments(run: Record<string, unknown>): SubagentCallSegment[] {
  const segments: SubagentCallSegment[] = [];
  const id = flat(run.id);
  const mode = flat(run.mode);
  const status = flat(run.status);
  const integration = flat(record(run.integration)?.status ?? run.integration);
  if (id) segments.push({ text: id, tone: "id" });
  if (mode) segments.push({ text: mode, tone: "meta" });
  if (status) segments.push({ text: status, tone: statusTone(status) });
  if (integration) segments.push({ text: integration, tone: integration === "conflict" || integration === "failed" ? "failed" : "meta" });
  return segments;
}

function runRows(label: string, run: Record<string, unknown>): SubagentCallRow[] {
  const rows: SubagentCallRow[] = [{ label, segments: runSegments(run) }];
  const title = flat(run.title);
  if (title) rows.push({ label: "name", segments: [{ text: title, tone: "title" }] });
  return rows;
}

function firstLine(text: unknown): string {
  if (typeof text !== "string") return "";
  const rows = text.split(/\r?\n/).map((row) => row.trim()).filter(Boolean);
  const line = rows.find((row) => !row.startsWith("#")) ?? rows[0] ?? "";
  return flat(line.replace(/^(#{1,6}\s+|[-*]\s+|>\s*)/, ""));
}

function parseResult(output: string): unknown {
  const body = output.replace(EVIDENCE_HEADER, "").trim();
  if (!body.startsWith("{") && !body.startsWith("[")) return undefined;
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Compact rows for a subagent tool card: the child id, title, mode and status,
 * plus the report's first line. Undefined when the output isn't a subagent
 * result (errors and plain text keep the generic output preview).
 */
export function subagentCallRows(name: string, output: string): readonly SubagentCallRow[] | undefined {
  if (!isSubagentCallTool(name)) return undefined;
  const value = parseResult(output);
  if (Array.isArray(value)) {
    const runs = value.map(record).filter((run): run is Record<string, unknown> => run !== undefined);
    if (runs.length === 0) return [{ label: "agents", segments: [{ text: "none", tone: "meta" }] }];
    const rows = runs
      .slice(0, MAX_RUN_ROWS)
      .flatMap((run, index) => runRows(runs.length === 1 ? "agent" : `agent ${index + 1}/${runs.length}`, run));
    if (runs.length > MAX_RUN_ROWS) rows.push({ label: "more", segments: [{ text: `${runs.length - MAX_RUN_ROWS} agents`, tone: "meta" }] });
    return rows;
  }
  const run = record(value);
  if (!run) return undefined;
  if (run.id === undefined) {
    const message = flat(run.message) || flat(run.status);
    return message ? [{ label: "agent", segments: [{ text: message, tone: "meta" }] }] : undefined;
  }
  const rows: SubagentCallRow[] = runRows("agent", run);
  const error = flat(run.error);
  if (error) rows.push({ label: "error", segments: [{ text: error, tone: "failed" }] });
  const report = firstLine(run.report);
  if (report) rows.push({ label: "report", segments: [{ text: report, tone: "title" }] });
  return rows;
}

/** The row's value as plain text, segments joined with ` · `. */
export function subagentCallRowText(row: SubagentCallRow): string {
  return row.segments.map((segment) => segment.text).join(" · ");
}

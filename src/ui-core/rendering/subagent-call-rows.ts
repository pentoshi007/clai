import { graphemeSlice } from "./text-width.js";
import { sanitizeDisplayText } from "./sanitize-display.js";
import { MAIN_AGENT_ID } from "../agents/agent-id.js";
import { statusTone, type AgentTone } from "../agents/agent-tone.js";

/** Tools whose transcript card shows compact child rows instead of their raw JSON result. */
export function isSubagentCallTool(name: string): boolean {
  return name.startsWith("subagent.") || name === "main.send" || name === "orchestration.status";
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

const EVIDENCE_HEADER = /^(READ-ONLY SUBAGENT EVIDENCE|SUBAGENT RESULT|HACKER SUBAGENT RESULT)\b[^\n]*\n?/;
const MAX_RUN_ROWS = 4;
const MAX_TEXT = 240;

function flat(value: unknown): string {
  if (typeof value !== "string") return "";
  const text = sanitizeDisplayText(value).replace(/\s+/g, " ").trim();
  return text.length > MAX_TEXT ? `${graphemeSlice(text, 0, MAX_TEXT - 1)}…` : text;
}

const CALL_TONE: Readonly<Record<AgentTone, SubagentCallTone>> = { idle: "meta", active: "active", done: "ok", failed: "failed" };

function callTone(status: string): SubagentCallTone {
  const tone = statusTone(status);
  return tone ? CALL_TONE[tone] : "meta";
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function verdictTone(verdict: string): SubagentCallTone {
  if (verdict === "accepted") return "ok";
  if (verdict === "reject") return "failed";
  return "active";
}

function runSegments(run: Record<string, unknown>): SubagentCallSegment[] {
  const segments: SubagentCallSegment[] = [];
  const id = flat(run.id);
  const kind = flat(run.role) || flat(run.mode);
  const status = typeof run.queuedAt === "number" ? "queued" : flat(run.status);
  const verdict = flat(run.verdict);
  const integration = flat(record(run.integration)?.status ?? run.integration);
  if (id) segments.push({ text: id, tone: "id" });
  if (kind) segments.push({ text: kind, tone: "meta" });
  if (status) segments.push({ text: status, tone: callTone(status) });
  if (verdict) segments.push({ text: verdict, tone: verdictTone(verdict) });
  if (integration) segments.push({ text: integration, tone: integration === "conflict" || integration === "failed" ? "failed" : "meta" });
  return segments;
}

function countLabel(value: unknown, noun: string, alwaysShow = false): string {
  if (typeof value !== "number") return "";
  return alwaysShow || value > 0 ? `${value} ${noun}` : "";
}

function orchestrationStatusSegments(value: Record<string, unknown>): SubagentCallSegment[] {
  const phase = flat(value.phase);
  const live = typeof value.liveChildren === "number" ? value.liveChildren : 0;
  const free = typeof value.freeSlots === "number" ? value.freeSlots : 0;
  const queued = countLabel(value.queuedReviews, "queued");
  const pending = countLabel(value.pendingPartitions, "pending");
  return [
    ...(phase ? [{ text: phase, tone: "active" as const }] : []),
    { text: `${live} live / ${free} free`, tone: "meta" as const },
    ...(queued ? [{ text: queued, tone: "active" as const }] : []),
    ...(pending ? [{ text: pending, tone: "meta" as const }] : []),
  ];
}

function orchestrationRows(value: Record<string, unknown>): SubagentCallRow[] {
  const rows: SubagentCallRow[] = [{ label: "status", segments: orchestrationStatusSegments(value) }];
  const review = flat(value.activeReviewKey);
  if (review) rows.push({ label: "review", segments: [{ text: review, tone: "id" }] });
  const counts = [
    countLabel(value.findings, "findings", true),
    countLabel(value.unvalidatedFindings, "unvalidated"),
    countLabel(value.staleReports, "stale"),
  ].filter(Boolean);
  if (counts.length) rows.push({ label: "counts", segments: [{ text: counts.join(" · "), tone: "meta" }] });
  return rows;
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

function messageRows(messages: readonly unknown[]): SubagentCallRow[] {
  return messages.map(flat).filter(Boolean).slice(0, MAX_RUN_ROWS)
    .map((text) => ({ label: "message", segments: [{ text, tone: "title" }] }));
}

function waitRows(run: Record<string, unknown>): SubagentCallRow[] {
  if (!Array.isArray(run.waitedFor)) return [];
  return run.waitedFor.flatMap(value => {
    const other = record(value);
    if (!other || !flat(other.id) || other.id === run.id) return [];
    return runRows("waited for", other);
  });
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
export function subagentCallRows(name: string, output: string, input = ""): readonly SubagentCallRow[] | undefined {
  if (!isSubagentCallTool(name)) return undefined;
  if (name === "main.send") return output.trim() ? messageRows([input]) : undefined;
  const parsed = parseResult(output);
  const value = name === "subagent.list" ? record(parsed)?.runs ?? parsed : parsed;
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
  if (name === "orchestration.status") return orchestrationRows(run);
  if (run.id === undefined) {
    const message = flat(run.message) || flat(run.status);
    return message ? [{ label: "agent", segments: [{ text: message, tone: "meta" }] }, ...waitRows(run)] : undefined;
  }
  const rows = runRows("agent", run);
  if (name === "subagent.wait") rows.push(...waitRows(run));
  if (name === "subagent.send") {
    rows.push(...messageRows([flat(run.sentMessage) || input]));
    const delivery = flat(run.delivery);
    if (delivery) rows.push({ label: "delivery", segments: [{ text: delivery, tone: "active" }] });
  }
  if (Array.isArray(run.messages)) rows.push(...messageRows(run.messages));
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

export function subagentCallTarget(name: string, output: string): string | undefined {
  if (name === "main.send") return MAIN_AGENT_ID;
  if (!isSubagentCallTool(name)) return undefined;
  const id = record(parseResult(output))?.id;
  return typeof id === "string" ? id : undefined;
}

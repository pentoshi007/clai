import type { ColorMode } from "../../app/ports/terminal-port.js";
import type { SubagentEvent, SubagentRun, SubagentStatus } from "../../agent/subagents/types.js";
import { redactSecrets } from "../../llm/provider.js";
import { parseFsReadSections } from "../../tools/fs/read-sections.js";
import { subagentDurationLabel } from "./duration.js";
import { displayScope } from "../../agent/subagents/scope.js";
import { pauseDescription } from "../../agent/subagents/handoff.js";
import { clipToColumns, wrapPagerLine } from "./pager-chrome.js";
import { renderMarkdownLines } from "./render-markdown-lines.js";
import { sanitizeDisplayText } from "./sanitize-display.js";
import { subagentToolCall, type SubagentReadTarget } from "./subagent-tool-usage.js";
import { terminalOutputLines } from "./terminal-output.js";
import { objectIdentity } from "./object-render-cache.js";
import { graphemeSlice, renderColumns } from "./text-width.js";
import type { Theme } from "./theme.js";

export interface SubagentSpan {
  readonly text: string;
  readonly fg: keyof Theme;
  readonly bold?: boolean | undefined;
}

export type SubagentSpanPaint = (span: SubagentSpan) => string;

export type SubagentToolStatus = "running" | "ok" | "failed" | "denied" | "missing";

export interface SubagentFeedTool {
  readonly kind: "tool";
  readonly label: string;
  readonly input: string;
  readonly reads?: readonly SubagentReadTarget[] | undefined;
  readonly status: SubagentToolStatus;
  readonly preview: readonly string[];
  readonly lines: number;
}

export type SubagentFeedEntry =
  | { readonly kind: "assistant"; readonly text: string }
  | { readonly kind: "notice"; readonly text: string }
  | SubagentFeedTool;

export interface SubagentFeedSection {
  readonly heading: string;
  readonly text: string;
}

export interface SubagentFeed {
  readonly title: string;
  readonly status: SubagentStatus;
  readonly summary: string;
  readonly duration: string;
  readonly cwd: string;
  readonly id: string;
  readonly recovery: string | undefined;
  readonly mode?: string | undefined;
  readonly checkpoint?: string | undefined;
  readonly integration?: string | undefined;
  readonly prompt: string;
  readonly context: string | undefined;
  readonly entries: readonly SubagentFeedEntry[];
  readonly report: SubagentFeedSection | undefined;
  readonly error: SubagentFeedSection | undefined;
}

export interface SubagentFeedAppearance {
  readonly width: number;
  readonly theme?: Theme | undefined;
  readonly colorMode?: ColorMode | undefined;
}

export interface SubagentActivityEvent extends SubagentEvent {
  readonly outputLines?: number | undefined;
}

const SUBAGENT_OUTPUT_PREVIEW_LINES = 3;
const PREVIEW_LINE_CHARS = 1024;
const RESULT_PREFIX = /^(Success|Error):\s*/;

interface ToolResult {
  readonly status: "ok" | "failed" | "denied";
  readonly reads: readonly SubagentReadTarget[] | undefined;
  readonly preview: readonly string[];
  readonly lines: number;
}

type MutableTool = { -readonly [K in keyof SubagentFeedTool]: SubagentFeedTool[K] };

type AssistantEntry = Extract<SubagentFeedEntry, { kind: "assistant" }>;

const results = new WeakMap<SubagentEvent, ToolResult | null>();
const assistants = new WeakMap<SubagentEvent, AssistantEntry | null>();
const markdownRows = new WeakMap<object, { readonly key: string; readonly rows: readonly string[] }>();

const RECOVERY_LABEL = {
  exact: "saved conversation checkpoint",
  history: "retained evidence; exact checkpoint unavailable",
  fresh: "fresh investigation",
} as const;

const STATUS_TONE: Readonly<Record<SubagentStatus, keyof Theme>> = {
  running: "activity",
  stopping: "activity",
  completed: "success",
  partial: "activity",
  paused: "activity",
  stopped: "muted",
  error: "diffDel",
};

const TOOL_TONE: Readonly<Record<SubagentToolStatus, keyof Theme>> = {
  running: "activity",
  ok: "success",
  failed: "diffDel",
  denied: "diffDel",
  missing: "muted",
};

const TOOL_GLYPH: Readonly<Record<SubagentToolStatus, string>> = {
  running: "→",
  ok: "✓",
  failed: "✗",
  denied: "✗",
  missing: "→",
};

const TOOL_META: Readonly<Partial<Record<SubagentToolStatus, string>>> = {
  running: "running",
  failed: "failed",
  denied: "denied",
  missing: "no result recorded",
};

function assistantText(text: string): string {
  return text.replace(/```tool\b[^\n]*\n?[\s\S]*?(?:```|$)/gi, "").trim();
}

function stripReportStatus(text: string): string {
  return text.replace(/^Status: (?:complete|partial)\b[^\n]*\n?/i, "").trim();
}

function assistantEntry(event: SubagentEvent): AssistantEntry | undefined {
  let entry = assistants.get(event);
  if (entry === undefined) {
    const text = assistantText(event.text);
    entry = text ? { kind: "assistant", text } : null;
    assistants.set(event, entry);
  }
  return entry ?? undefined;
}

function outputLines(body: string, name: string): readonly string[] {
  const lines = terminalOutputLines(body, name) ?? body.split("\n");
  let end = lines.length;
  while (end > 0 && !lines[end - 1]!.trim()) end -= 1;
  return end === lines.length ? lines : lines.slice(0, end);
}

function displayLine(line: string): string {
  return sanitizeDisplayText(redactSecrets(graphemeSlice(line, 0, PREVIEW_LINE_CHARS))).replace(/\t/g, "    ");
}

export function compactSubagentResult(event: SubagentEvent): SubagentActivityEvent {
  const match = RESULT_PREFIX.exec(event.text);
  if (!match || /^Error:\s*Tool denied\b/.test(event.text)) return event;
  const lines = outputLines(event.text.slice(match[0].length), "");
  const preview = lines.slice(0, SUBAGENT_OUTPUT_PREVIEW_LINES).map((line) => graphemeSlice(line, 0, PREVIEW_LINE_CHARS));
  const text = `${match[0]}${preview.join("\n")}`;
  return text.length === event.text.length ? event : { ...event, text, outputLines: lines.length };
}

function toolResult(event: SubagentActivityEvent, name: string): ToolResult | undefined {
  const cached = results.get(event);
  if (cached !== undefined) return cached ?? undefined;
  const match = RESULT_PREFIX.exec(event.text);
  let result: ToolResult | null = null;
  if (match) {
    const body = event.text.slice(match[0].length);
    const sections = parseFsReadSections(body);
    if (sections.length > 0) {
      result = {
        status: sections.every((section) => section.ok) ? "ok" : "failed",
        reads: sections.map((section) => ({ path: section.path, ok: section.ok })),
        preview: [],
        lines: 0,
      };
    } else if (match[1] === "Error" && /^Tool denied\b/.test(body)) {
      result = { status: "denied", reads: undefined, preview: [], lines: 0 };
    } else if (match[1] === "Success" && name === "fs.read") {
      result = { status: "ok", reads: undefined, preview: [], lines: 0 };
    } else {
      const lines = outputLines(body, name);
      result = {
        status: match[1] === "Success" ? "ok" : "failed",
        reads: undefined,
        preview: lines.slice(0, SUBAGENT_OUTPUT_PREVIEW_LINES).map(displayLine),
        lines: event.outputLines ?? lines.length,
      };
    }
  }
  results.set(event, result);
  return result ?? undefined;
}

function settledReads(reads: readonly SubagentReadTarget[] | undefined, result: ToolResult): readonly SubagentReadTarget[] | undefined {
  if (!reads) return result.reads;
  if (!result.reads) return reads;
  return reads.map((read, index) => (result.reads![index]?.ok === false ? { ...read, ok: false } : read));
}

function standaloneTool(result: ToolResult): SubagentFeedTool {
  const label = result.reads ? "Explored" : "Tool";
  return { kind: "tool", label, input: "", reads: result.reads, status: result.status, preview: result.preview, lines: result.lines };
}

export function subagentFeedEntries(run: SubagentRun, events: readonly SubagentEvent[] = run.events): readonly SubagentFeedEntry[] {
  const entries: SubagentFeedEntry[] = [];
  const report = run.report?.trim();
  const reportBody = report ? stripReportStatus(report) : "";
  let pending: MutableTool | undefined;
  let pendingName = "";
  const settle = (status: SubagentToolStatus): void => {
    if (pending) pending.status = status;
    pending = undefined;
  };
  const appendAssistant = (event: SubagentEvent): void => {
    const entry = assistantEntry(event);
    if (!entry) return;
    if (report && (entry.text.startsWith(report) || (reportBody && stripReportStatus(entry.text).startsWith(reportBody)))) return;
    const previous = entries.at(-1);
    if (previous?.kind !== "assistant" || previous.text !== entry.text) entries.push(entry);
  };
  const appendTool = (event: SubagentEvent): void => {
    const call = subagentToolCall(event.text);
    if (call) {
      pending = { kind: "tool", label: call.label, input: call.input, reads: call.reads, status: "running", preview: [], lines: 0 };
      pendingName = call.name;
      entries.push(pending);
      return;
    }
    const result = toolResult(event, pending ? pendingName : "");
    if (!result) return;
    if (!pending) { entries.push(standaloneTool(result)); return; }
    pending.reads = settledReads(pending.reads, result);
    pending.preview = result.preview;
    pending.lines = result.lines;
    settle(result.status);
  };
  const appendNotice = (event: SubagentEvent): void => {
    const settlement = /^(completed|partial|paused|stopped|error) · attempt (\d+)(?:\n|$)/.exec(event.text);
    if (settlement || /^(?:Attempt \d+:|Parent follow-up for attempt \d+:)/.test(event.text)) settle("missing");
    if (settlement?.[1] === run.status && Number(settlement[2]) === run.attempt) return;
    if (run.error && event.text === `Subagent did not complete: ${run.error}`) return;
    entries.push({ kind: "notice", text: event.text });
  };
  for (const event of events) {
    if (event.kind === "assistant") appendAssistant(event);
    else if (event.kind === "tool") appendTool(event);
    else appendNotice(event);
  }
  settle(run.status === "running" ? "running" : "missing");
  return entries;
}

const INTEGRATION_LABEL: Readonly<Record<NonNullable<SubagentRun["integration"]>["status"], string>> = {
  applied: "merged into the main workspace",
  held: "changes held · /subagents apply|discard",
  conflict: "conflicts with the main workspace · /subagents apply|discard",
  discarded: "changes discarded",
  none: "no file changes",
  direct: "edited the main workspace in place",
  failed: "integration failed",
};

function integrationLabel(run: SubagentRun): string | undefined {
  const integration = run.integration;
  if (!integration) {
    return run.mode === "implement" && run.workspace?.isolation === "worktree" && run.status !== "running" && run.status !== "stopping"
      ? INTEGRATION_LABEL.held : undefined;
  }
  const files = integration.files.length ? ` · ${integration.files.length} file${integration.files.length === 1 ? "" : "s"}` : "";
  const conflicts = integration.conflicts?.length ? ` · conflicts: ${integration.conflicts.join(", ")}` : "";
  const markers = integration.markers?.length ? ` · markers in ${integration.markers.join(", ")}` : "";
  const detail = integration.detail ? ` · ${integration.detail}` : "";
  return `${INTEGRATION_LABEL[integration.status]}${files}${conflicts}${markers}${detail}`;
}

export function buildSubagentFeed(run: SubagentRun, entries: readonly SubagentFeedEntry[], now = Date.now()): SubagentFeed {
  const duration = subagentDurationLabel(run, now);
  const isolated = run.workspace?.isolation === "worktree";
  const limits = [run.maxToolCalls && `${run.maxToolCalls} tool calls`, run.maxRuntimeMs && `${run.maxRuntimeMs / 1000}s`].filter(Boolean);
  return {
    title: run.title,
    status: run.status,
    summary: `${run.status} · attempt ${run.attempt} · ${run.activeProvider ?? run.provider}/${run.activeModel ?? run.model}`,
    duration: duration ? `${duration[0]!.toUpperCase()}${duration.slice(1)}` : "",
    cwd: isolated ? `${run.workspace!.checkout} (isolated worktree of ${run.workspace!.source})` : run.cwd,
    id: run.id,
    recovery: run.recovery ? RECOVERY_LABEL[run.recovery] : undefined,
    mode: run.mode === "implement" ? `implement · scope ${displayScope(run.scope ?? [], run.workspace?.source ?? run.cwd).join(", ")}` : undefined,
    checkpoint: run.status === "paused" && run.pause
      ? `${pauseDescription(run.pause)} · /subagents restart ${run.id}${run.queuedDirection ? " (use queued direction)" : " <direction>"} or /subagents stop ${run.id}`
      : limits.length ? `Limit: ${limits.join(" or ")} per attempt` : undefined,
    integration: integrationLabel(run),
    prompt: run.prompt,
    context: [run.context, run.queuedDirection && `Queued direction: ${run.queuedDirection}`].filter(Boolean).join("\n\n") || undefined,
    entries,
    report: run.report ? { heading: run.status === "partial" ? "Partial report · investigation unfinished" : "Report", text: run.report } : undefined,
    error: run.error ? { heading: run.status === "stopped" ? "Stopped" : "Error", text: run.error } : undefined,
  };
}

function emptyActivity(feed: SubagentFeed): string {
  return feed.status === "running" ? "Waiting for the first update…" : "No activity recorded.";
}

type SubagentFeedLine = readonly SubagentSpan[];

function textLines(text: string, fg: keyof Theme): SubagentFeedLine[] {
  return text.split("\n").map((line) => [{ text: line, fg }]);
}

function heading(text: string): SubagentFeedLine {
  return [{ text, fg: "magenta", bold: true }];
}

function field(label: string, value: string): SubagentFeedLine {
  return [{ text: label, fg: "cyan" }, { text: value, fg: "muted" }];
}

function toolLines(tool: SubagentFeedTool): SubagentFeedLine[] {
  const tone = TOOL_TONE[tool.status];
  const lines: SubagentFeedLine[] = [[
    { text: `${TOOL_GLYPH[tool.status]} ${tool.label}`, fg: tone, bold: true },
    ...(tool.input ? [{ text: ` ${tool.input}`, fg: "inputBorder" as const }] : []),
  ]];
  for (const [index, read] of (tool.reads ?? []).entries()) {
    lines.push([
      { text: `${index === 0 ? "  └ " : "    "}Read `, fg: "toolOutput" },
      { text: `${read.ok === false ? "✗ " : ""}${sanitizeDisplayText(redactSecrets(read.path))}`, fg: read.ok === false ? "diffDel" : "inputBorder" },
    ]);
  }
  if (tool.status === "denied") lines.push([{ text: "  Denied", fg: "diffDel" }]);
  else if (tool.status === "running") lines.push([{ text: "  In progress", fg: "activity" }]);
  else if (tool.status === "missing") lines.push([{ text: "  No result recorded", fg: "muted" }]);
  else if (tool.status === "failed" && tool.preview.length === 0 && !tool.reads) lines.push([{ text: "  Failed", fg: "diffDel" }]);
  const output: keyof Theme = tool.status === "failed" ? "diffDel" : "toolOutput";
  for (const [index, line] of tool.preview.entries()) lines.push([{ text: `${index === 0 ? "  └ " : "    "}${line}`, fg: output }]);
  if (tool.lines > tool.preview.length) lines.push([{ text: `    … +${tool.lines - tool.preview.length} lines`, fg: "muted" }]);
  return lines;
}

function subagentFeedLines(feed: SubagentFeed): SubagentFeedLine[] {
  const activity = feed.entries.flatMap((entry) =>
    entry.kind === "tool" ? toolLines(entry) : entry.kind === "notice" ? textLines(`Notice: ${entry.text}`, "activity") : textLines(entry.text, "foreground"));
  const tone = STATUS_TONE[feed.status];
  return [
    heading(`# ${feed.title}`),
    [{ text: feed.status, fg: tone, bold: true }, { text: feed.summary.slice(feed.status.length), fg: "muted" }],
    ...(feed.duration ? [[{ text: feed.duration, fg: "muted" as const }]] : []),
    field("Workspace: ", feed.cwd),
    ...(feed.mode ? [field("Mode: ", feed.mode)] : []),
    ...(feed.checkpoint ? [field("Checkpoint: ", feed.checkpoint)] : []),
    ...(feed.integration ? [field("Integration: ", feed.integration)] : []),
    field("Agent: ", feed.id),
    ...(feed.recovery ? [field("Recovery: ", feed.recovery)] : []),
    [],
    heading("## Assignment"),
    ...textLines(feed.prompt, "foreground"),
    ...(feed.context ? [[], heading("## Context"), ...textLines(feed.context, "foreground")] : []),
    [],
    heading("## Activity"),
    ...(activity.length ? activity : [[{ text: emptyActivity(feed), fg: "muted" as const }]]),
    ...(feed.report ? [[], heading(`## ${feed.report.heading}`), ...textLines(feed.report.text, "foreground")] : []),
    ...(feed.error ? [[], heading(`## ${feed.error.heading}`), ...textLines(feed.error.text, feed.status === "stopped" ? "muted" : "diffDel")] : []),
  ];
}

export function subagentFeedText(feed: SubagentFeed): string {
  return subagentFeedLines(feed).map((line) => line.map((span) => span.text).join("")).join("\n");
}

export function paintSubagentFeedLines(feed: SubagentFeed, paint: SubagentSpanPaint): string[] {
  return subagentFeedLines(feed).map((line) => line.filter((span) => span.text).map(paint).join(""));
}

class FeedWriter {
  readonly rows: string[] = [];

  constructor(
    private readonly width: number,
    private readonly paint: SubagentSpanPaint,
  ) {}

  gap(): void {
    if (this.rows.length > 0 && this.rows.at(-1) !== "") this.rows.push("");
  }

  row(spans: readonly SubagentSpan[], tail: readonly SubagentSpan[] = []): void {
    const tailWidth = tail.reduce((total, span) => total + renderColumns(span.text), 0);
    const budget = Math.max(1, this.width - tailWidth);
    let used = 0;
    let line = "";
    for (const span of spans) {
      const size = renderColumns(span.text);
      if (used + size <= budget) {
        line += this.paint(span);
        used += size;
        continue;
      }
      const room = Math.max(0, budget - used - 1);
      const clipped = clipToColumns(span.text, room);
      if (clipped) line += this.paint({ ...span, text: clipped });
      line += this.paint({ text: "…", fg: "hint" });
      used = budget;
      break;
    }
    for (const span of tail) line += this.paint(span);
    this.rows.push(line || " ");
  }

  wrapped(text: string, first: SubagentSpan, fg: keyof Theme): void {
    const indent = " ".repeat(renderColumns(first.text));
    const body = sanitizeDisplayText(text).replace(/\t/g, "    ");
    let lead = true;
    for (const source of body.split("\n")) {
      for (const chunk of wrapPagerLine(source, Math.max(1, this.width - indent.length))) {
        this.row([lead ? first : { text: indent, fg }, { text: chunk.trimEnd(), fg }]);
        lead = false;
      }
    }
  }

  markdown(text: string, bullet: SubagentSpan, appearance: SubagentFeedAppearance, owner?: object): void {
    const indent = " ".repeat(renderColumns(bullet.text));
    const width = Math.max(20, this.width - indent.length);
    const key = `${width}|${appearance.colorMode ?? ""}|${objectIdentity(appearance.theme)}`;
    const cached = owner ? markdownRows.get(owner) : undefined;
    let lines = cached?.key === key ? cached.rows : undefined;
    if (!lines) {
      lines = renderMarkdownLines(sanitizeDisplayText(text), { width, stripOuterIndent: true, theme: appearance.theme, colorMode: appearance.colorMode });
      if (owner) markdownRows.set(owner, { key, rows: lines });
    }
    for (const [index, line] of (lines.length > 0 ? lines : [" "]).entries()) {
      const lead = index === 0 ? this.paint(bullet) : indent;
      this.rows.push(line.trim() ? `${lead}${this.paint({ text: line, fg: "response" })}` : "");
    }
  }
}

function writeTool(out: FeedWriter, tool: SubagentFeedTool): void {
  const tone = TOOL_TONE[tool.status];
  const meta = TOOL_META[tool.status];
  out.row(
    [
      { text: "● ", fg: tone },
      { text: tool.label, fg: tone, bold: true },
      ...(tool.input ? [{ text: ` ${tool.input}`, fg: "inputBorder" as const }] : []),
    ],
    meta ? [{ text: " · ", fg: "hint" }, { text: meta, fg: tool.status === "failed" || tool.status === "denied" ? "diffDel" : "hint" }] : [],
  );
  for (const [index, read] of (tool.reads ?? []).entries()) {
    out.row([
      { text: index === 0 ? "  └ " : "    ", fg: "toolOutput" },
      { text: "Read ", fg: "toolOutput" },
      { text: sanitizeDisplayText(redactSecrets(read.path)), fg: read.ok === false ? "diffDel" : "inputBorder" },
    ]);
  }
  const output: keyof Theme = tool.status === "failed" ? "diffDel" : "toolOutput";
  for (const [index, line] of tool.preview.entries()) {
    out.row([{ text: index === 0 ? "  └ " : "    ", fg: output }, { text: line, fg: output }]);
  }
  if (tool.lines > tool.preview.length) {
    out.row([{ text: `    … +${tool.lines - tool.preview.length} lines`, fg: "muted" }]);
  } else if (tool.preview.length === 0 && !tool.reads && tool.status !== "denied" && tool.status !== "failed") {
    const empty = tool.status === "ok" ? "(no output)" : tool.status === "running" ? "waiting for output" : "no result recorded";
    out.row([{ text: "  └ ", fg: "hint" }, { text: empty, fg: "hint" }]);
  }
}

export function renderSubagentFeed(feed: SubagentFeed, appearance: SubagentFeedAppearance, paint: SubagentSpanPaint): string[] {
  const out = new FeedWriter(Math.max(20, Math.floor(appearance.width)), paint);
  const tone = STATUS_TONE[feed.status];
  out.row([
    { text: "● ", fg: tone },
    { text: feed.status, fg: tone, bold: true },
    { text: feed.summary.slice(feed.status.length), fg: "muted" },
    ...(feed.duration ? [{ text: ` · ${feed.duration.toLowerCase()}`, fg: "muted" as const }] : []),
  ]);
  out.row([{ text: "  Workspace ", fg: "hint" }, { text: feed.cwd, fg: "muted" }]);
  if (feed.mode) out.row([{ text: "  Mode ", fg: "hint" }, { text: feed.mode, fg: "muted" }]);
  if (feed.checkpoint) out.wrapped(feed.checkpoint, { text: "  ", fg: "hint" }, feed.status === "paused" ? "activity" : "muted");
  if (feed.integration) out.wrapped(feed.integration, { text: "  Integration ", fg: "hint" }, /held|conflict|failed/.test(feed.integration) ? "activity" : "muted");
  if (feed.recovery) out.row([{ text: "  Recovery ", fg: "hint" }, { text: feed.recovery, fg: "muted" }]);
  out.gap();
  out.wrapped(feed.prompt, { text: "› ", fg: "userBorder" }, "foreground");
  if (feed.context) {
    out.gap();
    out.row([{ text: "  Context", fg: "hint" }]);
    out.wrapped(feed.context, { text: "  ", fg: "muted" }, "muted");
  }
  for (const entry of feed.entries) {
    out.gap();
    if (entry.kind === "tool") writeTool(out, entry);
    else if (entry.kind === "notice") out.wrapped(entry.text, { text: "• ", fg: "muted" }, "muted");
    else out.markdown(entry.text, { text: "• ", fg: "magenta" }, appearance, entry);
  }
  if (feed.entries.length === 0) {
    out.gap();
    out.row([{ text: `  ${emptyActivity(feed)}`, fg: "hint" }]);
  }
  if (feed.report) {
    out.gap();
    out.row([{ text: "◆ ", fg: "magenta", bold: true }, { text: feed.report.heading, fg: "magenta", bold: true }]);
    out.markdown(feed.report.text, { text: "  ", fg: "response" }, appearance);
  }
  if (feed.error) {
    out.gap();
    const errorTone = feed.status === "stopped" ? "muted" : "diffDel";
    out.row([{ text: "◆ ", fg: errorTone, bold: true }, { text: feed.error.heading, fg: errorTone, bold: true }]);
    out.wrapped(feed.error.text, { text: "  ", fg: errorTone }, errorTone);
  }
  return out.rows;
}

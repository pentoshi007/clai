import { graphemeSlice } from "../../ui-core/rendering/text-width.js";
import { isItemExpanded, type ToolItem, type ToolStatus } from "../../ui-core/state/transcript-types.js";
import { presentFsReadArgs, presentTranscriptTool, toolStatusText } from "../../ui-core/rendering/tool-presenter.js";
import { shouldShowToolElapsed } from "../../ui-core/rendering/duration.js";
import { toolStatusBall } from "../../ui-core/rendering/tool-status-ball.js";
import { pendingArgumentsText } from "../../ui-core/rendering/pending-arguments.js";
import { restoredTerminalArgs } from "../../agent/parser/terminal-args.js";
import { sanitizeDisplayText } from "../../ui-core/rendering/sanitize-display.js";
import { parseFsReadSections } from "../../tools/fs/read-sections.js";
import { subagentCallRows, subagentCallTarget, type SubagentCallTone } from "../../ui-core/rendering/subagent-call-rows.js";
import { jobCallCard, type JobCallCard } from "../../ui-core/rendering/job-call-rows.js";
import { clipToWidth } from "../render/ansi-text.js";
import type { ThemeToken } from "../render/ink-theme.js";
import { layoutWidth } from "../render/measure.js";
import { wrapAnsiLine } from "../render/wrap.js";
import { clipRow, formatElapsed, separator, type BlockContext } from "./block-context.js";
import { appendDisclosure } from "./disclosure-lines.js";
import { BACKGROUND_SHELL_HINT, foregroundShellId } from "../../ui-core/actions/background-shell.js";
import { logicalOutputLines, outputBodyRows, OUTPUT_PREVIEW_LINES, PREVIEW_LINE_CHARS } from "./output-lines.js";

export const TOOL_STATUS_TOKEN: Readonly<Record<ToolStatus, ThemeToken>> = {
  queued: "muted",
  running: "activity",
  ok: "success",
  failed: "diffDel",
  blocked: "diffDel",
};

export function toolGlyph(ctx: BlockContext, status: ToolStatus): string {
  return toolStatusBall(status, ctx.now, ctx.ink.theme, ctx.ink.colorMode, ctx.ink.unicode);
}

export function toolElapsed(ctx: BlockContext, item: ToolItem): string | undefined {
  if (item.status === "blocked" || item.status === "queued" || !shouldShowToolElapsed(item.name)) return undefined;
  const start = item.startedAt ?? item.timestamp;
  const span = item.status === "running" ? ctx.now - start : item.endedAt === undefined ? -1 : item.endedAt - start;
  const label = formatElapsed(span);
  return label || undefined;
}

export function toolSuffix(ctx: BlockContext, item: ToolItem, statusLabel: string): string {
  const label = item.status === "ok" ? undefined : toolStatusText(statusLabel);
  const token = item.status === "failed" || item.status === "blocked" ? "diffDel" : "hint";
  const elapsed = toolElapsed(ctx, item);
  const parts = [label ? ctx.ink.fg(token, label) : undefined, elapsed ? ctx.ink.fg(TOOL_STATUS_TOKEN[item.status], elapsed) : undefined]
    .filter((part): part is string => part !== undefined);
  return parts.join(ctx.ink.fg("hint", separator(ctx)));
}

export function hintRows(ctx: BlockContext, indent: string, text: string): string[] {
  return wrapAnsiLine(text, Math.max(1, ctx.width - layoutWidth(indent)))
    .map((row) => clipRow(ctx, `${indent}${ctx.ink.fg("hint", row)}`));
}

function inputSource(item: ToolItem): string {
  return sanitizeDisplayText(restoredTerminalArgs(item.name, item.argsDisplay)).replace(/\s+$/, "");
}

function headline(ctx: BlockContext, item: ToolItem, input = "", titleOverride?: string): string {
  const token = TOOL_STATUS_TOKEN[item.status];
  const { name, statusLabel } = presentTranscriptTool(item);
  const title = `${toolGlyph(ctx, item.pending ? "queued" : item.status)} ${ctx.ink.style(titleOverride ?? name, { fg: token, bold: true })}`;
  const suffix = toolSuffix(ctx, item, statusLabel);
  const meta = suffix ? `${ctx.ink.fg("hint", separator(ctx))}${suffix}` : "";
  const budget = Math.max(1, ctx.width - layoutWidth(meta));
  const args = input ? ` ${ctx.ink.fg("foreground", input)}` : "";
  const head = clipToWidth(`${title}${args}`, budget, ctx.glyphs.ellipsis);
  return clipRow(ctx, `${head}${meta}`);
}

function readHeaderLines(ctx: BlockContext, item: ToolItem, expanded: boolean): string[] {
  const parsed = presentFsReadArgs(item.argsDisplay);
  const files = parsed.files ?? [parsed];
  const sections = parseFsReadSections(ctx.spool.tail(item.toolCallId));
  const lines = [headline(ctx, item)];
  for (const [index, file] of files.entries()) {
    if (!file.path) continue;
    const section = sections.find((entry) => entry.index === index + 1);
    const token = section?.ok === false ? "diffDel" : "foreground";
    const body = `${ctx.ink.fg("toolOutput", "Read")} ${ctx.ink.fg(token, file.path)}`;
    const prefix = index === 0 ? ctx.ink.fg("toolOutput", `  ${ctx.glyphs.bodyBranch} `) : "    ";
    const width = Math.max(1, ctx.width - 4);
    const rows = expanded ? wrapAnsiLine(body, width) : [clipToWidth(body, width, ctx.glyphs.ellipsis)];
    for (const [row, chunk] of rows.entries()) lines.push(clipRow(ctx, `${row === 0 ? prefix : "    "}${chunk}`));
  }
  if (expanded && item.argsDisplay.trim()) {
    lines.push(...hintRows(ctx, "    ", "Input"));
    lines.push(...outputBodyRows(ctx, logicalOutputLines(inputSource(item)), true, { token: "foreground", branch: false }));
  }
  return lines;
}

const SUBAGENT_TONE: Readonly<Record<SubagentCallTone, ThemeToken>> = {
  id: "inputBorder",
  title: "toolOutput",
  meta: "hint",
  ok: "success",
  active: "activity",
  failed: "diffDel",
};

function subagentRows(ctx: BlockContext, item: ToolItem) {
  return item.status === "blocked" ? undefined : subagentCallRows(item.name, ctx.spool.tail(item.toolCallId) || item.summary || "", item.argsDisplay);
}

function compactCard(ctx: BlockContext, item: ToolItem): JobCallCard | undefined {
  const agent = subagentRows(ctx, item);
  return agent ? { rows: agent } : jobCallCard(item, ctx.spool.tail(item.toolCallId));
}

function compactHeaderLines(ctx: BlockContext, item: ToolItem, card: JobCallCard): string[] {
  const lines = [headline(ctx, item, "", card.title)];
  const width = Math.max(1, ctx.width - 4);
  const dot = ctx.ink.fg("hint", separator(ctx));
  for (const [index, row] of card.rows.entries()) {
    const value = row.segments.map((segment) => ctx.ink.fg(SUBAGENT_TONE[segment.tone], segment.text)).join(dot);
    const body = clipToWidth(`${ctx.ink.fg("hint", row.label)} ${value}`, width, ctx.glyphs.ellipsis);
    lines.push(clipRow(ctx, `${index === 0 ? ctx.ink.fg("hint", `  ${ctx.glyphs.bodyBranch} `) : "    "}${body}`));
  }
  return lines;
}

function previewHeaderLines(ctx: BlockContext, item: ToolItem, expanded: boolean): string[] {
  const input = inputSource(item);
  const first = input.split("\n", 1)[0]?.trim() ?? "";
  const multiline = input.includes("\n");
  const preview = graphemeSlice(first, 0, PREVIEW_LINE_CHARS);
  const clipped = multiline || preview !== first ? `${preview} ${ctx.glyphs.ellipsis}` : preview;
  const lines = [headline(ctx, item, clipped)];
  const inputBudget = Math.max(0, ctx.width - layoutWidth(headline(ctx, item)) - 1);
  if (expanded && input && (multiline || layoutWidth(first) > inputBudget)) {
    lines.push(...hintRows(ctx, "    ", "Input"));
    lines.push(...outputBodyRows(ctx, logicalOutputLines(input), true, { token: "foreground", branch: false }));
  }
  return lines;
}

export function toolHeaderLines(ctx: BlockContext, item: ToolItem): string[] {
  if (item.pending) return [headline(ctx, item)];
  const expanded = isItemExpanded(ctx.state, item);
  if (item.name === "fs.read") return readHeaderLines(ctx, item, expanded);
  const compact = compactCard(ctx, item);
  if (compact) return compactHeaderLines(ctx, item, compact);
  return previewHeaderLines(ctx, item, expanded);
}

export interface ToolBodyOptions {
  readonly maxRows?: number;
}

function bodySource(ctx: BlockContext, item: ToolItem): string {
  const output = ctx.spool.tail(item.toolCallId);
  return output.trim() ? output : (item.status === "blocked" ? item.reason : item.summary) ?? "";
}

function appendArtifactNotice(ctx: BlockContext, item: ToolItem, lines: string[], truncated: boolean): void {
  const notice = ctx.spool.notice?.(item.toolCallId);
  if (notice) lines.push(...hintRows(ctx, "    ", notice));
  else if (truncated) lines.push(...hintRows(ctx, "    ", "Earlier output is saved in the artifact"));
  if (item.artifactPath && (notice ? notice.startsWith("Large output") : truncated)) {
    appendDisclosure(ctx, lines, true, { label: "+ full output", chord: "/output", action: "output" });
  }
}

function appendShellHint(ctx: BlockContext, lines: string[]): void {
  const row = lines.at(-1)!;
  const suffix = `${separator(ctx)}${BACKGROUND_SHELL_HINT}`;
  if (layoutWidth(row) + layoutWidth(suffix) <= ctx.width) {
    lines[lines.length - 1] = row + ctx.ink.fg("hint", suffix);
    return;
  }
  lines.push(...hintRows(ctx, "    ", BACKGROUND_SHELL_HINT));
}

function emptyBodyRows(ctx: BlockContext, item: ToolItem): string[] {
  const open = item.status === "queued" || item.status === "running";
  return outputBodyRows(ctx, [open ? "waiting for output" : "(no output)"], false, { token: "hint" });
}

function hideCollapsedBody(ctx: BlockContext, item: ToolItem): boolean {
  if (item.status === "failed" || item.status === "blocked") return false;
  return item.name === "fs.read" || compactCard(ctx, item) !== undefined;
}

export function buildToolBodyLines(ctx: BlockContext, item: ToolItem, options: ToolBodyOptions = {}): string[] {
  if (item.pending) return hintRows(ctx, "    ", pendingArgumentsText(ctx.now - item.timestamp));
  const expanded = isItemExpanded(ctx.state, item);
  const source = logicalOutputLines(bodySource(ctx, item), item.name);
  const hiddenRead = !expanded && hideCollapsedBody(ctx, item);
  const maxLines = options.maxRows ?? OUTPUT_PREVIEW_LINES;
  const lines = hiddenRead ? [] : outputBodyRows(ctx, source, expanded, { maxLines });
  const truncated = ctx.spool.state(item.toolCallId)?.truncated === true;
  if (expanded) appendArtifactNotice(ctx, item, lines, truncated);
  if (!hiddenRead && !source.length) lines.push(...emptyBodyRows(ctx, item));
  appendToolFooter(ctx, item, lines, expanded, hiddenRead || truncated ? 0 : Math.max(0, source.length - maxLines));
  return lines;
}

function appendToolFooter(ctx: BlockContext, item: ToolItem, lines: string[], expanded: boolean, hidden: number): void {
  const opensAgent = !expanded && subagentRows(ctx, item) !== undefined && subagentCallTarget(item.name, ctx.spool.tail(item.toolCallId) || item.summary || "") !== undefined;
  appendDisclosure(ctx, lines, expanded, opensAgent ? { hidden, label: "+ click to open agent", action: "output" } : { hidden });
  if (foregroundShellId(item)) appendShellHint(ctx, lines);
}

export function buildToolLines(ctx: BlockContext, item: ToolItem, options: ToolBodyOptions = {}): string[] {
  const header = toolHeaderLines(ctx, item);
  return [...header, ...buildToolBodyLines({ ...ctx, lineOffset: header.length }, item, options)];
}

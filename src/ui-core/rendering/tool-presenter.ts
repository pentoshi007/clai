
import type { BoundedTextState } from "../../app/events/event-buffer.js";
import type { ToolItem, ToolStatus } from "../state/transcript-types.js";
import {
  fileToolTitle,
  isFileMutationTool,
} from "../../tools/file-diff.js";
import { sanitizeDisplayText } from "./sanitize-display.js";
import { MAX_FS_READ_FILES } from "../../tools/fs/read-input.js";
import { restoredTerminalArgs } from "../../agent/parser/terminal-args.js";
import { terminalOutputView } from "./terminal-output.js";
import { firstPagerRow, wrapPagerLine } from "./pager-chrome.js";
import { graphemeSlice, renderColumns } from "./text-width.js";
import { transcriptToolLabel } from "./tool-usage-label.js";

const STATUS_GLYPH: Record<ToolStatus, string> = {
  queued: "○",
  running: "●",
  ok: "✓",
  failed: "✗",
  blocked: "⊘",
};

const STATUS_LABEL: Record<ToolStatus, string> = {
  queued: "queued",
  running: "running",
  ok: "done",
  failed: "failed",
  blocked: "blocked",
};

// Hide only these UI status words; retain exit details and other labels.
export function toolStatusText(label: string): string {
  return label.replace(/^(?:running|failed|done)\b(?:\s*·\s*|\s+)?/, "");
}

export interface ToolPresentation {
  readonly glyph: string;
  readonly statusLabel: string;
  readonly name: string;
  readonly argsLabel: string | undefined;
  readonly argsDisplay: string | undefined;
  readonly detail: string | undefined;
  readonly pathLine: string | undefined;
  readonly isFileDiff: boolean;
}

function pathFromArgsDisplay(
  toolName: string,
  argsDisplay: string | undefined,
): string {
  const raw = (argsDisplay ?? "").trim();
  if (!raw) return "";
  if (!raw.startsWith("{")) return raw;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.path === "string" && parsed.path) return parsed.path;
    if (Array.isArray(parsed.files)) {
      const n = parsed.files.length;
      return n > 0 ? `${n} file(s)` : "files";
    }
  } catch {
  }
  return toolName === "fs.writeMany" ? "files" : "";
}

const ARGS_PREVIEW_MAX_LINES = 3;

const FAILURE_DETAIL_CHARS = 120;

export function clampArgsDisplay(raw: string | undefined): string | undefined {
  if (!raw) return raw ?? undefined;
  const lines = raw.split("\n");
  const kept = lines.slice(0, ARGS_PREVIEW_MAX_LINES);
  const hidden = lines.length - kept.length;
  if (hidden > 0) {
    kept.push(`··· +${hidden} more line${hidden === 1 ? "" : "s"} · click for full ···`);
  }
  return kept.join("\n");
}

const ARGS_MORE_MARKER = /^··· \+(\d+) more lines? · click for full ···$/;

export const ARGS_PREVIEW_MAX_CHARS = 240;

const ARGS_PREVIEW_MIN_FRAGMENT = 16;

interface ArgsLayout {
  readonly rows: readonly string[];
  readonly hidden: number;
  readonly clipped: boolean;
}

function layoutArgsRows(logical: readonly string[], carried: number, width: number, maxRows: number, maxChars: number): ArgsLayout {
  let hidden = carried;
  let clipped = false;
  let budget = Math.max(1, maxChars);
  const rows: string[] = [];
  for (let index = 0; index < logical.length; index += 1) {
    if (rows.length >= maxRows || budget <= 0) {
      hidden += logical.length - index;
      break;
    }
    let line = logical[index]!;
    if (rows.length > 0 && budget < ARGS_PREVIEW_MIN_FRAGMENT && renderColumns(line) > budget) {
      hidden += logical.length - index;
      break;
    }
    if (renderColumns(line) > budget) {
      line = firstPagerRow(line, budget).trimEnd();
      clipped = true;
    }
    budget -= renderColumns(line);
    const wrapped = wrapPagerLine(line, Math.max(1, width));
    const room = maxRows - rows.length;
    rows.push(...wrapped.slice(0, room));
    if (wrapped.length > room || clipped) {
      clipped = true;
      hidden += logical.length - index - 1;
      break;
    }
  }
  return { rows, hidden, clipped };
}

export function boundArgsRows(
  argsDisplay: string,
  width: number,
  maxRows = ARGS_PREVIEW_MAX_LINES,
  maxChars = ARGS_PREVIEW_MAX_CHARS,
): string {
  const lines = argsDisplay.split("\n");
  const marker = ARGS_MORE_MARKER.exec(lines.at(-1) ?? "");
  const logical = marker ? lines.slice(0, -1) : lines;
  const carried = marker ? Number(marker[1]) : 0;
  let layout = layoutArgsRows(logical, carried, width, maxRows, maxChars);
  const truncated = layout.hidden > 0 || layout.clipped;
  if (truncated && maxRows > 1 && layout.rows.length >= maxRows) {
    layout = layoutArgsRows(logical, carried, width, maxRows - 1, maxChars);
  }
  const { rows, hidden, clipped } = layout;
  if (hidden > 0) return [...rows, `··· +${hidden} more line${hidden === 1 ? "" : "s"} · click for full ···`].join("\n");
  if (clipped) return [...rows, "··· click for full ···"].join("\n");
  return rows.join("\n");
}

export interface PathArgsRow {
  readonly path: string;
  readonly options: string | undefined;
}

export interface FsReadArgsPresentation extends PathArgsRow {
  readonly files?: readonly PathArgsRow[];
}

export interface ImageArgsPresentation extends PathArgsRow {
  readonly images?: readonly PathArgsRow[];
}

function pathOptions(parsed: Record<string, unknown>): string | undefined {
  const options = Object.entries(parsed)
    .filter(([key, value]) => key !== "path" && value !== undefined)
    .map(([key, value]) => `${key}=${typeof value === "string" ? JSON.stringify(value) : String(value)}`)
    .join(" · ");
  return options ? sanitizeDisplayText(options) : undefined;
}

function presentPathRow(entry: unknown): PathArgsRow | undefined {
  if (typeof entry === "string") return { path: sanitizeDisplayText(entry), options: undefined };
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
  const parsed = entry as Record<string, unknown>;
  if (typeof parsed.path !== "string") return undefined;
  return { path: sanitizeDisplayText(parsed.path), options: pathOptions(parsed) };
}

function pathArgsRows(list: readonly unknown[]): readonly PathArgsRow[] {
  return list.slice(0, MAX_FS_READ_FILES).flatMap((entry) => presentPathRow(entry) ?? []);
}

function pathArgsLabel(list: readonly unknown[], noun: string): string {
  return `${list.length} ${noun}${list.length === 1 ? "" : "s"}`;
}

function parsePathArgs(raw: string): Record<string, unknown> | undefined {
  if (!raw.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

export function presentFsReadArgs(raw: string | undefined): FsReadArgsPresentation {
  const value = (raw ?? "").trim();
  if (!value) return { path: "", options: undefined };
  const parsed = parsePathArgs(value);
  if (parsed && Array.isArray(parsed.files)) {
    return { path: pathArgsLabel(parsed.files, "file"), options: undefined, files: pathArgsRows(parsed.files) };
  }
  const single = parsed ? presentPathRow(parsed) : undefined;
  if (single) return single;
  const lines = value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length > 1) return { path: lines[0]!, options: lines.slice(1).join(" · ") };
  const legacy = /^(.*?)\s{2}lines\s+(.+)$/.exec(lines[0]!);
  if (legacy) return { path: legacy[1]!, options: `lines=${legacy[2]}` };
  return { path: lines[0]!, options: undefined };
}

export function presentImageArgs(raw: string | undefined): ImageArgsPresentation {
  const value = (raw ?? "").trim();
  if (!value) return { path: "", options: undefined };
  const parsed = parsePathArgs(value);
  if (parsed && Array.isArray(parsed.paths)) {
    return { path: pathArgsLabel(parsed.paths, "image"), options: undefined, images: pathArgsRows(parsed.paths) };
  }
  const single = parsed ? presentPathRow(parsed) : undefined;
  return single ?? { path: sanitizeDisplayText(value), options: undefined };
}

function fileToolPath(item: ToolItem): string {
  if (item.name === "fs.writeMany" && item.fileChanges?.length) return `${item.fileChanges.length} file(s)`;
  if (item.fileChanges?.[0]?.path) return item.fileChanges[0].path;
  if (item.name !== "fs.writeMany") return pathFromArgsDisplay(item.name, item.argsDisplay);
  return item.status === "failed" || item.status === "blocked" ? "files" : "";
}

function toolFailureDetail(item: ToolItem): string | undefined {
  if (item.status === "blocked") return item.reason;
  if (item.status !== "failed" || !item.summary) return undefined;
  const summaryLines = item.summary.split("\n");
  const terminalError = item.name.startsWith("terminal.") ? summaryLines.find(line => /^\[[A-Z_]+\]/.test(line)) : undefined;
  const short = (terminalError ?? summaryLines[0])?.trim();
  if (!short || /^Full output saved/i.test(short)) return undefined;
  return short.length <= FAILURE_DETAIL_CHARS ? short : `${graphemeSlice(short, 0, FAILURE_DETAIL_CHARS - 1).trimEnd()}…`;
}

function toolStatusLabel(item: ToolItem): string {
  const label = STATUS_LABEL[item.status];
  if (item.exitCode === undefined || item.exitCode === 0 || item.status !== "failed" && item.status !== "ok") return label;
  let why: string | undefined;
  if (item.exitCode === 127) why = "not found";
  if (item.exitCode === 126) why = "not executable";
  return why ? `${label} · ${item.exitCode} · ${why}` : `${label} · ${item.exitCode}`;
}

export function presentTool(item: ToolItem): ToolPresentation {
  if (item.pending) {
    return {
      glyph: STATUS_GLYPH.queued, statusLabel: "pending", name: item.name,
      argsLabel: undefined, argsDisplay: undefined, detail: "receiving arguments",
      pathLine: undefined, isFileDiff: false,
    };
  }
  const fileDiff = isFileMutationTool(item.name) || Boolean(item.fileChanges?.length);
  let name = item.name;
  let argsLabel: string | undefined;
  if (item.argsDisplay) argsLabel = item.name === "shell.exec" || item.name === "terminal.start" ? "command" : "input";
  if (item.name === "terminal.send" && item.argsDisplay) argsLabel = "action";
  let argsDisplay = clampArgsDisplay(restoredTerminalArgs(item.name, item.argsDisplay ?? "") || undefined);
  let pathLine: string | undefined;
  if (fileDiff) {
    const titled = fileToolTitle(item.name, item.status, fileToolPath(item), item.fileChanges?.[0]?.kind);
    name = titled.title;
    pathLine = item.name === "fs.writeMany" ? undefined : titled.pathLine ?? item.fileChanges?.[0]?.path;
    argsLabel = undefined;
    argsDisplay = undefined;
  }
  return {
    glyph: STATUS_GLYPH[item.status], statusLabel: toolStatusLabel(item), name, argsLabel, argsDisplay,
    detail: toolFailureDetail(item), pathLine,
    isFileDiff: item.name !== "fs.delete" && Boolean(item.fileChanges?.length),
  };
}

export function presentTranscriptTool(item: ToolItem): ToolPresentation {
  const presented = presentTool(item);
  const name = transcriptToolLabel(item.name, presented.name);
  return name === presented.name ? presented : { ...presented, name };
}

export function writeManyFileLabel(change: {
  readonly path: string;
  readonly kind: string;
}): string {
  const base = change.path.split(/[/\\]/).pop() || change.path;
  const mark =
    change.kind === "create" ? "+" : change.kind === "overwrite" ? "~" : "·";
  return `${mark} ${base}`;
}

export interface OutputPresentation {
  readonly lines: readonly string[];
  readonly hiddenAboveCount: number;
  readonly truncatedNotice: string | undefined;
}

export type ToolOutputPreview = "head-tail" | "first-three";

export const TOOL_PREVIEW_HEAD_LINES = 1;
export const TOOL_PREVIEW_TAIL_LINES = 2;
const TOOL_PREVIEW_FIRST_LINES = 3;
const EXPANDED_OVERFLOW_LINES_PER_END = 3;
const EXPANDED_SAFE_CHARS = 400_000;
const EXPANDED_SAFE_LINES = 4_000;
const SAMPLE_CHARS = 4_000;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function isSpoolNoiseLine(line: string): boolean {
  const t = line.trim();
  if (!t) return false;
  if (t === "ok" || t === "failed" || t === "✓" || t === "✗") return true;
  if (/^full output saved to\b/i.test(t)) return true;
  if (/^Full output saved to:\s*/i.test(t)) return true;
  if (/^\.\.\. full output saved to\b/i.test(t)) return true;
  if (/^\.\.\. live preview truncated/i.test(t)) return true;
  if (/^\(tool still running/i.test(t)) return true;
  if (t === "...") return true;
  if (/^artifact:\s+/i.test(t)) return true;
  if (/^\[batch\]\b/i.test(t)) return true;
  return false;
}

export function sampleEnds(raw: string, eachEnd = SAMPLE_CHARS): string {
  if (raw.length <= eachEnd * 2) return raw;
  return `${graphemeSlice(raw, 0, eachEnd)}\n…\n${graphemeSlice(raw, raw.length - eachEnd)}`;
}

function roughLineCount(raw: string): number {
  if (!raw) return 0;
  let n = 1;
  for (let i = 0; i < raw.length; i += 1) {
    if (raw.charCodeAt(i) === 10) n += 1;
  }
  return raw.endsWith("\n") ? n - 1 : n;
}

const PRINTABLE_CARET_CSI = /\^\[\[[0-9;?]*[ -/]*[@-~]/g;

function stripPrintableCaretCsi(text: string): string {
  return text.replace(PRINTABLE_CARET_CSI, "");
}

export function cleanToolOutputLines(raw: string): string[] {
  const safe = stripPrintableCaretCsi(sanitizeDisplayText(raw));
  if (safe.length === 0) return [];
  const out: string[] = [];
  let lastKept: string | undefined;
  for (const line of safe.split("\n")) {
    if (isSpoolNoiseLine(line)) continue;
    if (line.trim() === "" && (out.length === 0 || lastKept === "")) continue;
    if (line === lastKept) continue;
    const deLinked = line.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
    out.push(deLinked);
    lastKept = line;
  }
  while (out.length > 0 && out[out.length - 1]!.trim() === "") out.pop();
  return out;
}

export function toolOutputGapLabel(hiddenLines: number): string {
  return `… ${hiddenLines} more line${hiddenLines === 1 ? "" : "s"}`;
}

export function collapseOutputLines<T>(
  lines: readonly T[],
  gapLine: (hiddenLines: number) => T,
  totalLines = lines.length,
  preview: ToolOutputPreview = "head-tail",
): { readonly lines: readonly T[]; readonly hiddenAboveCount: number } {
  if (preview === "first-three") {
    const visible = lines.slice(0, TOOL_PREVIEW_FIRST_LINES);
    return { lines: visible, hiddenAboveCount: Math.max(0, totalLines - visible.length) };
  }
  const head = lines.slice(0, TOOL_PREVIEW_HEAD_LINES);
  const tail = lines.slice(Math.max(head.length, lines.length - TOOL_PREVIEW_TAIL_LINES));
  const hiddenAboveCount = Math.max(0, totalLines - head.length - tail.length);
  return {
    lines: hiddenAboveCount > 0 ? [...head, gapLine(hiddenAboveCount), ...tail] : [...head, ...tail],
    hiddenAboveCount,
  };
}

export function presentOutput(
  tail: string,
  state: BoundedTextState | undefined,
  expanded: boolean,
  toolName = "",
  preview: ToolOutputPreview = "head-tail",
): OutputPresentation {
  const totalLines = roughLineCount(tail);
  const truncatedNotice = state?.truncated
    ? `output truncated in memory (${formatBytes(state.droppedBytes)} dropped; full output saved to disk)`
    : undefined;

  const terminal = terminalOutputView(tail, toolName);
  if (terminal) {
    if (!expanded && preview === "first-three") {
      return {
        ...collapseOutputLines([...terminal.body, ...terminal.metadata], toolOutputGapLabel, undefined, preview),
        truncatedNotice,
      };
    }
    const limit = expanded ? EXPANDED_SAFE_LINES : 8;
    const hiddenAboveCount = Math.max(0, terminal.body.length - limit);
    const body = hiddenAboveCount > 0
      ? [...terminal.body.slice(0, limit - 2), toolOutputGapLabel(hiddenAboveCount), ...terminal.body.slice(-2)]
      : terminal.body;
    return { lines: [...body, ...terminal.metadata], hiddenAboveCount, truncatedNotice };
  }

  if (expanded) {
    const source =
      tail.length <= EXPANDED_SAFE_CHARS
        ? tail
        : sampleEnds(tail, Math.floor(EXPANDED_SAFE_CHARS / 2));
    const cleaned = cleanToolOutputLines(source);
    if (cleaned.length <= EXPANDED_SAFE_LINES) {
      const hidden =
        source !== tail
          ? Math.max(0, totalLines - cleaned.length)
          : 0;
      return { lines: cleaned, hiddenAboveCount: hidden, truncatedNotice };
    }
    const head = cleaned.slice(0, EXPANDED_OVERFLOW_LINES_PER_END);
    const visibleTail = cleaned.slice(-EXPANDED_OVERFLOW_LINES_PER_END);
    const hiddenAboveCount = Math.max(
      0,
      cleaned.length - EXPANDED_OVERFLOW_LINES_PER_END * 2,
    );
    return {
      lines: [...head, `··· ${hiddenAboveCount} lines more · open pager ···`, ...visibleTail],
      hiddenAboveCount,
      truncatedNotice,
    };
  }

  const source = preview === "first-three" ? tail : sampleEnds(tail, SAMPLE_CHARS);
  const cleaned = cleanToolOutputLines(source);
  return {
    ...collapseOutputLines(cleaned, toolOutputGapLabel, source === tail ? cleaned.length : totalLines, preview),
    truncatedNotice,
  };
}

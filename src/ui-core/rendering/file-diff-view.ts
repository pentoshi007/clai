
import { relative } from "node:path";
import type {
  DiffLine,
  DiffOp,
  FileChange,
  ModalDiffLine,
} from "../../tools/file-diff.js";
import {
  buildModalLines,
  formatUnifiedPreview,
} from "../../tools/file-diff.js";
import { getActiveProjectRoot } from "../../agent/project-root.js";
import { safeCwd } from "../../os/cwd.js";
import type { Theme } from "./theme.js";
import {
  emptyCarry,
  highlightLineForPath,
  type LangId,
  type SyntaxKind,
  type SyntaxSpan,
} from "./syntax-highlight.js";

export type DiffLineTone = "context" | "add" | "del" | "gap" | "header";

/**
 * Columns a diff code row loses to card chrome in the OpenTUI transcript:
 * card border (2) + card padding (2) + the " │ " gutter separator (3).
 * The code budget must subtract these or long lines run through the border.
 */
export const DIFF_CARD_CHROME_COLS = 7;

/** Tabs in diff code always render at this width, in every UI and pager. */
export const DIFF_TAB_WIDTH = 4;

/** Marker drawn between two preview hunks that are not adjacent in the file. */
export const DIFF_HUNK_GAP = "⋯";

export function diffCardMaxLineChars(paneWidth: number, gutterChars: number): number {
  return Math.max(8, paneWidth - gutterChars - DIFF_CARD_CHROME_COLS);
}

export function clipDiffCardText(text: string, max: number): string {
  if (max <= 0) return "";
  const chars = [...text];
  if (chars.length <= max) return text;
  if (max === 1) return "…";
  return chars.slice(0, max - 1).join("") + "…";
}

export interface PresentedDiffRow {
  readonly tone: DiffLineTone;
  readonly gutter: string;
  readonly prefix: string;
  readonly text: string;
  readonly displayText: string;
  readonly spans: readonly SyntaxSpan[];
}

const DEFAULT_WRAP = 72;

export function gutterWidth(change: FileChange): number {
  let max = 1;
  for (const h of change.previewHunks) {
    for (const l of h.lines) {
      const n = l.newLine ?? l.oldLine ?? 0;
      if (n > max) max = n;
    }
  }
  for (const n of change.addedNewLines) {
    if (n > max) max = n;
  }
  return String(max).length;
}

function lineGutter(dl: DiffLine, width: number): string {
  const n =
    dl.op === "del"
      ? dl.oldLine
      : dl.newLine ?? dl.oldLine;
  if (typeof n !== "number") return " ".repeat(width);
  return String(n).padStart(width, " ");
}

function prefixFor(op: DiffOp): string {
  if (op === "add") return "+";
  if (op === "del") return "−";
  return " ";
}

export function expandTabs(text: string, tabWidth: number): string {
  if (tabWidth <= 0 || !text.includes("\t")) return text;
  let out = "";
  let column = 0;
  for (const char of text) {
    if (char === "\t") {
      const pad = tabWidth - (column % tabWidth);
      out += " ".repeat(pad);
      column += pad;
      continue;
    }
    out += char;
    column += 1;
  }
  return out;
}

export type ParsedDiffLineTone = "add" | "del" | "context" | "header";

export interface ParsedDiffLine {
  readonly gutter: string;
  readonly prefix: string;
  readonly code: string;
  readonly tone: ParsedDiffLineTone;
}

const MODAL_DIFF_LINE = /^(?<gutter>[\d ]{0,8}) │ (?<rest>.*)$/;

export function parseModalDiffLine(line: string): ParsedDiffLine | null {
  const match = MODAL_DIFF_LINE.exec(line);
  if (!match?.groups) return null;
  const gutter = match.groups.gutter ?? "";
  const rest = match.groups.rest ?? "";
  if (/^[+\-−] /.test(rest)) {
    const prefix = rest[0]!;
    const tone = prefix === "+" ? "add" : "del";
    return { gutter, prefix, code: rest.slice(2), tone };
  }
  if (rest.startsWith("  ")) {
    return { gutter, prefix: " ", code: rest.slice(2), tone: "context" };
  }
  return { gutter, prefix: " ", code: rest, tone: "header" };
}

export function wrapCodeLine(text: string, max: number): string[] {
  const width = Math.max(8, max);
  if (text.length <= width) return [text];
  const out: string[] = [];
  for (let i = 0; i < text.length; i += width) {
    out.push(text.slice(i, i + width));
  }
  return out.length > 0 ? out : [""];
}

export function sliceSpans(
  spans: readonly SyntaxSpan[],
  start: number,
  end: number,
): SyntaxSpan[] {
  if (end <= start) return [];
  const out: SyntaxSpan[] = [];
  let cursor = 0;
  for (const s of spans) {
    const sStart = cursor;
    const sEnd = cursor + s.text.length;
    cursor = sEnd;
    if (sEnd <= start || sStart >= end) continue;
    const from = Math.max(0, start - sStart);
    const to = Math.min(s.text.length, end - sStart);
    if (to > from) {
      out.push({ kind: s.kind, text: s.text.slice(from, to) });
    }
  }
  return out;
}

export function syntaxColor(kind: SyntaxKind, theme: Theme): string {
  switch (kind) {
    case "keyword":
      return theme.synKeyword;
    case "string":
      return theme.synString;
    case "comment":
      return theme.synComment;
    case "number":
      return theme.synNumber;
    case "function":
      return theme.synFunction;
    case "type":
      return theme.synType;
    case "property":
      return theme.synProperty;
    case "operator":
      return theme.synOperator;
    case "regex":
      return theme.synRegex;
    case "punctuation":
      return theme.muted;
    default:
      return theme.foreground;
  }
}

export function rowBackground(
  tone: DiffLineTone,
  theme: Theme,
): string | undefined {
  if (tone === "add") return theme.diffAddBg;
  if (tone === "del") return theme.diffDelBg;
  return undefined;
}

export function presentFileChangePreview(
  change: FileChange,
  options: { maxLineChars?: number; maxRows?: number; tabWidth?: number } = {},
): PresentedDiffRow[] {
  const maxLineChars = options.maxLineChars ?? DEFAULT_WRAP;
  const maxRows = options.maxRows ?? 80;
  const tabWidth = options.tabWidth ?? 0;
  const rows: PresentedDiffRow[] = [];
  const carry = emptyCarry();

  if (change.binary) {
    rows.push({
      tone: "header",
      gutter: "",
      prefix: " ",
      text: `binary · ${change.basename}`,
      displayText: `binary · ${change.basename}`,
      spans: [{ kind: "plain", text: `binary · ${change.basename}` }],
    });
    return rows;
  }

  const width = gutterWidth(change);
  let used = 0;

  for (const [hunkIndex, hunk] of change.previewHunks.entries()) {
    if (used >= maxRows) break;
    if (hunkIndex > 0) {
      rows.push({
        tone: "gap",
        gutter: " ".repeat(width),
        prefix: " ",
        text: DIFF_HUNK_GAP,
        displayText: DIFF_HUNK_GAP,
        spans: [{ kind: "plain", text: DIFF_HUNK_GAP }],
      });
      used += 1;
      if (used >= maxRows) break;
    }
    for (const dl of hunk.lines) {
      if (used >= maxRows) break;
      const text = expandTabs(dl.text, tabWidth);
      const fullSpans = highlightLineForPath(text, change.path, carry);
      const chunks = wrapCodeLine(text, maxLineChars);
      let offset = 0;
      for (let ci = 0; ci < chunks.length; ci += 1) {
        if (used >= maxRows) break;
        const chunk = chunks[ci]!;
        const end = offset + chunk.length;
        const spans = sliceSpans(fullSpans, offset, end);
        rows.push({
          tone: dl.op,
          gutter: ci === 0 ? lineGutter(dl, width) : " ".repeat(width),
          prefix: ci === 0 ? prefixFor(dl.op) : " ",
          text: chunk,
          displayText: chunk,
          spans:
            spans.length > 0
              ? spans
              : [{ kind: "plain" as const, text: chunk }],
        });
        used += 1;
        offset = end;
      }
    }
  }

  if (change.truncated || used >= maxRows) {
    const totalTouched = Math.max(
      change.stats.newLines,
      change.stats.added + change.stats.removed,
    );
    const remaining = Math.max(0, totalTouched - used);
    const gap =
      remaining > 0
        ? `··· +${remaining} more · click for full ···`
        : `··· +${change.stats.added}/−${change.stats.removed} · click for full ···`;
    rows.push({
      tone: "gap",
      gutter: " ".repeat(width),
      prefix: "·",
      text: gap,
      displayText: gap,
      spans: [{ kind: "plain", text: gap }],
    });
  }

  if (rows.length === 0) {
    const empty = "(no line changes)";
    rows.push({
      tone: "context",
      gutter: " ".repeat(width),
      prefix: " ",
      text: empty,
      displayText: empty,
      spans: [{ kind: "plain", text: empty }],
    });
  }

  return rows;
}

export function presentAllFileChangePreviews(
  changes: readonly FileChange[],
  options: { maxLineChars?: number } = {},
): Array<{ change: FileChange; rows: PresentedDiffRow[] }> {
  return changes.map((change) => ({
    change,
    rows: presentFileChangePreview(change, options),
  }));
}

export function fileChangeExportText(change: FileChange): string {
  const head = `${change.kind} ${change.path}`;
  const body = formatUnifiedPreview(change);
  return `${head}\n${body}`;
}

export interface ModalPagerRow {
  readonly gutter: string;
  readonly body: string;
  readonly tone: DiffOp | "header";
  readonly spans: readonly SyntaxSpan[];
  readonly code: string;
}

export function buildModalPagerRows(
  change: FileChange,
  options: { maxHighlightLines?: number } = {},
): ModalPagerRow[] {
  const maxHl = options.maxHighlightLines ?? 5_000;
  const lines = buildModalLines(change);
  const width = Math.max(
    1,
    ...lines.map((l) =>
      typeof l.lineNo === "number"
        ? String(l.lineNo).length
        : typeof l.oldLineNo === "number"
          ? String(l.oldLineNo).length
          : 1,
    ),
  );
  const carry = emptyCarry();
  const rows: ModalPagerRow[] = [];
  const title = `${change.kind} · ${relativeDisplayPath(change.path)}`;

  rows.push({
    gutter: " ".repeat(width),
    body: title,
    tone: "header",
    spans: [{ kind: "plain", text: title }],
    code: title,
  });
  rows.push({
    gutter: " ".repeat(width),
    body: `+${change.stats.added} −${change.stats.removed} lines`,
    tone: "header",
    spans: [
      {
        kind: "plain",
        text: `+${change.stats.added} −${change.stats.removed} lines`,
      },
    ],
    code: `+${change.stats.added} −${change.stats.removed} lines`,
  });
  rows.push({
    gutter: " ".repeat(width),
    body: "",
    tone: "header",
    spans: [{ kind: "plain", text: "" }],
    code: "",
  });

  let idx = 0;
  for (const l of lines) {
    const num =
      l.op === "del"
        ? typeof l.oldLineNo === "number"
          ? String(l.oldLineNo).padStart(width, " ")
          : " ".repeat(width)
        : typeof l.lineNo === "number"
          ? String(l.lineNo).padStart(width, " ")
          : " ".repeat(width);
    const p = l.op === "add" ? "+" : l.op === "del" ? "−" : " ";
    const text = expandTabs(l.text, DIFF_TAB_WIDTH);
    const spans =
      idx < maxHl
        ? highlightLineForPath(text, change.path, carry)
        : ([{ kind: "plain" as const, text }] as SyntaxSpan[]);
    rows.push({
      gutter: num,
      body: `${p} ${text}`,
      tone: l.op,
      spans,
      code: text,
    });
    idx += 1;
  }
  return rows;
}

/** Pager title for one file's diff: "fs.edit · src/a.ts · +3 −1". */
export function fileChangePagerTitle(toolName: string, change: FileChange): string {
  return `${toolName} · ${relativeDisplayPath(change.path)} · +${change.stats.added} −${change.stats.removed}`;
}

/** Rows buildModalPagerRows puts above the code: kind · path, the +/− counts, and a spacer. */
const MODAL_HEADER_ROWS = 3;

export function formatModalPlainText(
  change: FileChange,
  options: { header?: boolean } = {},
): string {
  const all = buildModalPagerRows(change);
  const rows = options.header === false ? all.slice(MODAL_HEADER_ROWS) : all;
  return rows
    .map((r) => {
      if (r.tone === "header") {
        return r.body ? `${r.gutter} │ ${r.body}` : `${r.gutter} │`;
      }
      return `${r.gutter} │ ${r.body}`;
    })
    .join("\n");
}

export type { ModalDiffLine, SyntaxSpan, LangId };

export function relativeDisplayPath(absPath: string): string {
  const roots = [getActiveProjectRoot(), safeCwd()].filter(
    (r): r is string => Boolean(r),
  );
  for (const root of roots) {
    try {
      const rel = relative(root, absPath);
      if (rel && !rel.startsWith("..") && !rel.startsWith("/")) {
        return rel.split("\\").join("/");
      }
    } catch {
    }
  }
  return absPath;
}

export function collapsedFileChangeLabel(change: FileChange): string {
  return `file  ${relativeDisplayPath(change.path)}`;
}

export function collapsedFileChangesLabel(changes: readonly FileChange[]): string {
  if (changes.length === 0) return "files";
  if (changes.length === 1) return collapsedFileChangeLabel(changes[0]!);
  const first = relativeDisplayPath(changes[0]!.path);
  return `files  ${changes.length}  ·  ${first}…`;
}

export type DiffHeaderRole = "muted" | "path" | "add" | "del";

export interface DiffHeaderSegment {
  readonly text: string;
  readonly role: DiffHeaderRole;
}

const HEADER_TITLE = /^((?:create|edit|overwrite|append|delete) · )(.+)$/;
const HEADER_STATS = /^(\+\d+)( )([−-]\d+)( lines?)$/;

/** Splits a pager diff header row into styled pieces: the path stands out and the +/− counts carry the diff colours. */
export function diffHeaderSegments(code: string): DiffHeaderSegment[] {
  const title = HEADER_TITLE.exec(code);
  if (title) return [{ text: title[1]!, role: "muted" }, { text: title[2]!, role: "path" }];
  const stats = HEADER_STATS.exec(code);
  if (stats) {
    return [
      { text: stats[1]!, role: "add" },
      { text: stats[2]!, role: "muted" },
      { text: stats[3]!, role: "del" },
      { text: stats[4]!, role: "muted" },
    ];
  }
  return [{ text: code, role: "muted" }];
}

export function diffHeaderColor(role: DiffHeaderRole, theme: Theme): string {
  if (role === "path") return theme.inputBorder;
  if (role === "add") return theme.diffAdd;
  if (role === "del") return theme.diffDel;
  return theme.muted;
}

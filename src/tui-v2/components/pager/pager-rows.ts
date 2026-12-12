import type { PagerMatch } from "../../../ui-core/state/pager-search.js";
import { wrapPagerLine } from "../../../ui-core/rendering/pager-chrome.js";
import {
  emptyCarry,
  highlightLineForPath,
  type SyntaxSpan,
} from "../../../ui-core/rendering/syntax-highlight.js";
import type { PagerBodyRegions, PagerCommandTone } from "../../../ui-core/rendering/pager-regions.js";
import type { preparePagerDisplay } from "../../rendering/pager-markdown.js";
import { parseDiffLine } from "./pager-line.js";

type PagerDisplay = ReturnType<typeof preparePagerDisplay>;

export type PagerRowKind = "markdown" | "diff" | "subagent" | "read-metadata" | "plain";

type FileReadPage = "first" | "continued";

export interface PagerRow {
  readonly key: string;
  readonly index: number;
  readonly line: string;
  readonly kind: PagerRowKind;
  readonly textOffset?: number | undefined;
  readonly textLength?: number | undefined;
  readonly spans?: readonly SyntaxSpan[] | undefined;
  readonly tone?: PagerCommandTone | undefined;
}

export interface LineSearch {
  readonly matches: readonly PagerMatch[];
  readonly active: number;
}

export const NO_MATCHES: readonly PagerMatch[] = [];

const READ_PATH_PREFIX = /^(?:file: |path: |# fs\.read (?:file=\d+\/\d+ )?path=)/;
const READ_PATH_SUFFIX = /(?: status=(?:ok|failed)|(?: lines=\d+-\d+ of \d+\+?| pattern="(?:\\.|[^"\\])*" matches=\d+\+? context=\d+)? bytes=\d+(?: truncated=true)?)$/;

export function readMetadataPathRange(line: string): { start: number; end: number } | undefined {
  const prefix = READ_PATH_PREFIX.exec(line)?.[0];
  if (!prefix) return undefined;
  const start = prefix.length;
  if (prefix === "path: " && /^\d+ files?$/.test(line.slice(start))) return undefined;
  const end = prefix.startsWith("#") ? READ_PATH_SUFFIX.exec(line)?.index ?? line.length : line.length;
  return { start, end };
}

function isReadMetadata(line: string, index: number, page: FileReadPage | undefined, codeStart: number | undefined): boolean {
  if (!page || codeStart === 0) return false;
  if (page === "first" && index === 0 && /^(?:path|file): /.test(line)) return true;
  return codeStart === undefined && /^# fs\.read (?:path=|file=\d+\/\d+ path=)/.test(line);
}

export function buildPagerRows(input: {
  readonly display: PagerDisplay;
  readonly lines: readonly string[];
  readonly contentCols: number;
  readonly useDiffGutters: boolean;
  readonly isSubagent: boolean;
  readonly highlightPath: string;
  readonly wrapRows?: boolean | undefined;
  readonly regions?: PagerBodyRegions | undefined;
  readonly readPage?: FileReadPage | undefined;
}): PagerRow[] {
  const { display, lines, contentCols, useDiffGutters, isSubagent, highlightPath } = input;
  const rows: PagerRow[] = [];
  const carry = emptyCarry();
  const regions = display.mode === "plain" ? input.regions : undefined;
  const inputEnd = regions?.inputEnd ?? 0;
  const codeStart = highlightPath ? regions?.codeStart : undefined;
  const codeEnd = regions?.codeEnd ?? lines.length;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (display.mode === "markdown") {
      let textOffset = 0;
      const chunks = input.wrapRows ? wrapPagerLine(line, contentCols, { preserveWhitespace: true }) : [line];
      chunks.forEach((chunk, part) => {
        rows.push({ key: `md-${index}-${part}`, index, line: chunk, kind: "markdown", textOffset });
        textOffset += chunk.length;
      });
      continue;
    }
    const parsed = useDiffGutters ? parseDiffLine(line) : null;
    if (parsed) {
      const header = parsed.tone === "header";
      const chunks = wrapPagerLine(
        parsed.code,
        Math.max(1, contentCols - (parsed.gutter.length + 3)),
        { preserveWhitespace: true },
      );
      const mark = parsed.tone === "add" ? "+" : parsed.tone === "del" ? "−" : " ";
      let codeOffset = 0;
      chunks.forEach((chunk, part) => {
        const gutter = part === 0 ? parsed.gutter : " ".repeat(parsed.gutter.length);
        rows.push({
          key: `${index}-${part}`,
          index,
          line: header ? `${gutter} │ ${chunk}` : `${gutter} │ ${mark} ${chunk}`,
          kind: "diff",
          textOffset: codeOffset,
          textLength: chunk.length,
          spans: header
            ? [{ kind: "plain", text: chunk }]
            : highlightLineForPath(chunk, highlightPath, carry),
        });
        codeOffset += chunk.length;
      });
      continue;
    }
    if (isSubagent && !useDiffGutters) {
      let textOffset = 0;
      const chunks = input.wrapRows ? wrapPagerLine(line, contentCols, { preserveWhitespace: true }) : [line];
      chunks.forEach((chunk, part) => {
        rows.push({ key: `${index}-${part}`, index, line: chunk, kind: "subagent", textOffset });
        textOffset += chunk.length;
      });
      continue;
    }
    const tone = index < inputEnd ? regions?.inputTone ?? "running" : undefined;
    const spans =
      codeStart !== undefined && index >= codeStart && index < codeEnd
        ? highlightLineForPath(line, highlightPath, carry)
        : undefined;
    const kind = isReadMetadata(line, index, input.readPage, codeStart) ? "read-metadata" : "plain";
    let spanOffset = 0;
    wrapPagerLine(line, contentCols, { preserveWhitespace: true }).forEach((chunk, part) => {
      rows.push({
        key: `${index}-${part}`,
        index,
        line: chunk,
        kind,
        textOffset: spanOffset,
        ...(tone ? { tone } : {}),
        ...(spans ? { spans: slicePagerSpans(spans, spanOffset, chunk.length) } : {}),
      });
      spanOffset += chunk.length;
    });
  }
  return rows;
}

export function slicePagerSpans<T extends { readonly text: string }>(
  spans: readonly T[],
  start: number,
  length: number,
): T[] {
  const result: T[] = [];
  let offset = 0;
  const end = start + length;
  for (const span of spans) {
    const next = offset + span.text.length;
    if (next > start && offset < end) {
      result.push({
        ...span,
        text: span.text.slice(Math.max(0, start - offset), Math.min(span.text.length, end - offset)),
      });
    }
    offset = next;
    if (offset >= end) break;
  }
  return result;
}

export function pagerRowId(row: Pick<PagerRow, "key">): string {
  return `pager-row-${row.key}`;
}

export function pagerRowForMatch(rows: readonly PagerRow[], match: PagerMatch): number {
  let fallback = -1;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (row.index !== match.line) continue;
    if (fallback < 0) fallback = index;
    const offset = row.textOffset ?? 0;
    if (match.column < offset + (row.textLength ?? row.line.length)) return index;
  }
  return fallback;
}

export function pagerRowWindow(count: number, top: number, height: number): { start: number; end: number } {
  const viewport = Math.max(1, Math.floor(height));
  const overscan = Math.max(16, viewport);
  const first = Math.max(0, Math.min(Math.floor(top), Math.max(0, count - viewport)));
  return { start: Math.max(0, first - overscan), end: Math.min(count, first + viewport + overscan) };
}

export function pagerRowSearch(search: LineSearch | undefined, offset: number, length: number): LineSearch {
  if (!search) return { matches: NO_MATCHES, active: -1 };
  const visible = search.matches.filter((match) => match.column < offset + length && match.column + match.length > offset);
  const active = search.matches[search.active];
  return {
    matches: visible.map((match) => {
      const column = Math.max(0, match.column - offset);
      const end = Math.min(length, match.column + match.length - offset);
      return { ...match, column, length: end - column };
    }),
    active: active ? visible.indexOf(active) : -1,
  };
}

export function groupPagerMatches(
  matches: readonly PagerMatch[],
  activeMatchIndex: number,
): ReadonlyMap<number, LineSearch> {
  const grouped = new Map<number, { matches: PagerMatch[]; start: number }>();
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index]!;
    const group = grouped.get(match.line);
    if (group) group.matches.push(match);
    else grouped.set(match.line, { matches: [match], start: index });
  }
  const active = matches[activeMatchIndex]?.line;
  const result = new Map<number, LineSearch>();
  for (const [line, group] of grouped) {
    result.set(line, {
      matches: group.matches,
      active: line === active ? activeMatchIndex - group.start : -1,
    });
  }
  return result;
}

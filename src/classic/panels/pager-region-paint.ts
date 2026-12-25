import { sliceSpans, syntaxColor } from "../../ui-core/rendering/file-diff-view.js";
import { wrapPagerLine } from "../../ui-core/rendering/pager-chrome.js";
import { pagerCommandColor, type PagerBodyRegions } from "../../ui-core/rendering/pager-regions.js";
import { emptyCarry, highlightLineForPath, type SyntaxSpan } from "../../ui-core/rendering/syntax-highlight.js";
import { sealStyle } from "../render/ansi-text.js";
import type { InkTheme, ThemeToken } from "../render/ink-theme.js";

const HIGHLIGHT_LINE_LIMIT = 5_000;
const READ_PATH_PREFIX = /^(?:file: |path: |# fs\.read (?:file=\d+\/\d+ )?path=)/;
const READ_PATH_SUFFIX = /(?: status=(?:ok|failed)|(?: lines=\d+-\d+ of \d+\+?| pattern="(?:\\.|[^"\\])*" matches=\d+\+? context=\d+)? bytes=\d+(?: truncated=true)?)$/;

function readMetadataPathRange(line: string): { start: number; end: number } | undefined {
  const prefix = READ_PATH_PREFIX.exec(line)?.[0];
  if (!prefix) return undefined;
  const start = prefix.length;
  if (prefix === "path: " && /^\d+ files?$/.test(line.slice(start))) return undefined;
  const end = prefix.startsWith("#") ? READ_PATH_SUFFIX.exec(line)?.index ?? line.length : line.length;
  return { start, end };
}

function paintReadMetadata(ink: InkTheme, chunk: string, range: { start: number; end: number }, offset: number): string {
  const start = Math.max(0, Math.min(chunk.length, range.start - offset));
  const end = Math.max(start, Math.min(chunk.length, range.end - offset));
  return sealStyle(
    ink.fg("aqua", chunk.slice(0, start)) +
      ink.fg("foreground", chunk.slice(start, end)) +
      ink.fg("aqua", chunk.slice(end)),
  );
}

export function plainPagerLineToken(line: string): ThemeToken {
  const t = line.trim();
  if (/^──\s*full output saved at/i.test(t)) return "response";
  if (/^\/Users\/|^\/home\/|^~\/|^\.clai\/|outputs\//i.test(t)) return "response";
  if (t.startsWith("─")) return "chip";
  if (/^(Approach|Tasks|Goal|Status)\b/i.test(t) && !t.includes("  ·")) return "cyan";
  if (/^Status\s+/i.test(t) || /^Updated\s+/i.test(t)) return "muted";
  if (/^[✓✗○◉–]\s/.test(t) || /^\s+[✓✗○◉–]\s/.test(line)) {
    if (t.startsWith("✓") || line.includes("  ✓")) return "success";
    if (t.startsWith("✗") || line.includes("  ✗")) return "accent";
    if (t.startsWith("◉") || line.includes("  ◉")) return "activity";
    return "muted";
  }
  if (/^(Next:|Plan is approved|All tasks completed)/i.test(t)) return "muted";
  if (/q\/esc:close|Esc or q to close/i.test(t)) return "muted";
  return "foreground";
}

function paintCode(ink: InkTheme, spans: readonly SyntaxSpan[], chunk: string): string {
  if (spans.length === 0) return ink.fg("foreground", chunk);
  let out = "";
  for (const span of spans) out += ink.hex(syntaxColor(span.kind, ink.theme), span.text);
  return sealStyle(out);
}

function isReadMetadataLine(line: string, index: number, codeStart: number | undefined): boolean {
  if (codeStart === 0) return false;
  if (index === 0 && /^(?:path|file): /.test(line)) return true;
  return codeStart === undefined && /^# fs\.read (?:path=|file=\d+\/\d+ path=)/.test(line);
}

export function regionPagerLines(
  logical: readonly string[],
  width: number,
  regions: PagerBodyRegions | undefined,
  path: string | undefined,
  ink: InkTheme,
): readonly string[] {
  const inputEnd = regions?.inputEnd ?? 0;
  const codeStart = path ? regions?.codeStart : undefined;
  const codeEnd = Math.min(regions?.codeEnd ?? logical.length, codeStart === undefined ? 0 : codeStart + HIGHLIGHT_LINE_LIMIT);
  const carry = emptyCarry();
  const out: string[] = [];
  logical.forEach((line, index) => {
    const chunks = wrapPagerLine(line, width, { preserveWhitespace: true });
    if (index < inputEnd) {
      const tone = pagerCommandColor(regions?.inputTone ?? "running");
      for (const chunk of chunks) out.push(ink.fg(tone, chunk));
      return;
    }
    const spans = path && codeStart !== undefined && index >= codeStart && index < codeEnd
      ? highlightLineForPath(line, path, carry)
      : undefined;
    if (spans) {
      let offset = 0;
      for (const chunk of chunks) {
        out.push(paintCode(ink, sliceSpans(spans, offset, offset + chunk.length), chunk));
        offset += chunk.length;
      }
      return;
    }
    const metadata = isReadMetadataLine(line, index, codeStart) ? readMetadataPathRange(line) : undefined;
    if (metadata) {
      let offset = 0;
      for (const chunk of chunks) {
        out.push(paintReadMetadata(ink, chunk, metadata, offset));
        offset += chunk.length;
      }
      return;
    }
    const token = plainPagerLineToken(line);
    for (const chunk of chunks) out.push(ink.fg(token, chunk));
  });
  return out;
}

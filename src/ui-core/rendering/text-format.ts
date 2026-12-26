import { graphemes, middleClipText, renderColumns } from "./text-width.js";

export function truncateMiddle(text: string, maxWidth: number): string {
  return middleClipText(text, maxWidth, Math.ceil((maxWidth - 1) * 0.6));
}

function* asciiBreaks(line: string, width: number, wordWrap: boolean): Generator<number> {
  let start = 0;
  while (start + width < line.length) {
    const space = wordWrap ? line.slice(start, start + width).lastIndexOf(" ") : -1;
    start += space > 0 ? space + 1 : width;
    yield start;
  }
}

function* lineBreaks(line: string, width: number, wordWrap: boolean): Generator<number> {
  if (/^[\x20-\x7e]*$/.test(line)) return yield* asciiBreaks(line, width, wordWrap);
  let start = 0;
  let used = 0;
  let spaceEnd = 0;
  let spaceWidth = 0;
  for (const { index, segment } of graphemes.segment(line)) {
    const size = renderColumns(segment);
    if (used + size > width && spaceEnd > start) {
      yield spaceEnd;
      start = spaceEnd;
      used -= spaceWidth;
    }
    if (used + size > width && index > start) {
      yield index;
      start = index;
      used = 0;
    }
    used += size;
    if (wordWrap && segment === " " && index > start) {
      spaceEnd = index + 1;
      spaceWidth = used;
    }
  }
}

export function forEachWrappedLine(
  text: string,
  width: number,
  visit: (start: number, end: number) => void | boolean,
  wordWrap = true,
): void {
  const columns = Math.max(1, Math.floor(width));
  let offset = 0;
  do {
    const newline = text.indexOf("\n", offset);
    const end = newline === -1 ? text.length : newline;
    let start = offset;
    for (const index of lineBreaks(text.slice(offset, end), columns, wordWrap)) {
      if (visit(start, offset + index) === false) return;
      start = offset + index;
    }
    if (visit(start, end) === false) return;
    offset = end + 1;
  } while (offset <= text.length);
}

export function wrapPlainString(
  text: string,
  width: number,
): { lineText: string; startIdx: number; endIdx: number }[] {
  const lines: { lineText: string; startIdx: number; endIdx: number }[] = [];
  forEachWrappedLine(text, width, (startIdx, endIdx) => {
    lines.push({ lineText: text.slice(startIdx, endIdx), startIdx, endIdx });
  });
  return lines;
}

export function relativeTime(iso: string): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const diffMs = Date.now() - then;
  if (diffMs < 0) return "just now";
  const sec = Math.floor(diffMs / 1000);
  if (sec < 60) return "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d ago`;
  const mon = Math.floor(day / 30);
  if (mon < 12) return `${mon}mo ago`;
  return `${Math.floor(mon / 12)}y ago`;
}

export function shortCwd(cwd: string): string {
  const trimmed = cwd.replace(/[\\/]+$/, "");
  const base = trimmed.split(/[\\/]/).pop() ?? trimmed;
  return base || trimmed;
}

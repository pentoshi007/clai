import stringWidth from "string-width";

// biome-ignore lint: ANSI escape sequences are intentional.
const SGR = /\x1b\[[0-9;]*m/g;
const CONTROL_SEQUENCE_START = new RegExp("[\\u001b\\u0080-\\u009f]");

function printableAscii(code: number): boolean {
  return code >= 0x20 && code < 0x7f;
}

const RUN_CACHE_LIMIT = 8192;
const RUN_CACHE_MAX_LENGTH = 512;
const runWidths = new Map<string, number>();
export const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const joinsFollowing = new Map<number, boolean>();

function joinsFollowingAscii(text: string, end: number): boolean {
  let last = end - 1;
  const code = text.charCodeAt(last);
  if (code >= 0xdc00 && code <= 0xdfff && last > 0) {
    const high = text.charCodeAt(last - 1);
    if (high >= 0xd800 && high <= 0xdbff) last -= 1;
  }
  const point = text.codePointAt(last)!;
  const cached = joinsFollowing.get(point);
  if (cached !== undefined) return cached;
  let segments = 0;
  for (const _ of graphemes.segment(`${String.fromCodePoint(point)}a`)) segments += 1;
  const joins = segments === 1;
  if (joinsFollowing.size >= RUN_CACHE_LIMIT) joinsFollowing.clear();
  joinsFollowing.set(point, joins);
  return joins;
}

function runWidth(run: string): number {
  const cached = runWidths.get(run);
  if (cached !== undefined) return cached;
  const width = stringWidth(run);
  if (run.length <= RUN_CACHE_MAX_LENGTH) {
    if (runWidths.size >= RUN_CACHE_LIMIT) runWidths.clear();
    runWidths.set(run, width);
  }
  return width;
}

function plainWidth(plain: string, measure = runWidth): number {
  const length = plain.length;
  let width = 0;
  let index = 0;
  while (index < length) {
    if (printableAscii(plain.charCodeAt(index))) {
      width += 1;
      index += 1;
      continue;
    }
    let start = index;
    if (start > 0 && printableAscii(plain.charCodeAt(start - 1))) {
      start -= 1;
      width -= 1;
    }
    let end = index + 1;
    for (;;) {
      while (end < length && !printableAscii(plain.charCodeAt(end))) end += 1;
      if (end < length && joinsFollowingAscii(plain, end)) {
        end += 1;
        continue;
      }
      break;
    }
    width += measure(plain.slice(start, end));
    index = end;
  }
  return width;
}

const SIMPLE_SGR = /\x1b\[(?:\d{1,3}(?:;\d{1,3})*)?m/g;

export function terminalWidth(text: string): number {
  if (text.length === 0) return 0;
  if (!CONTROL_SEQUENCE_START.test(text)) return plainWidth(text);
  const plain = text.replace(SIMPLE_SGR, "");
  return CONTROL_SEQUENCE_START.test(plain) ? stringWidth(text) : plainWidth(plain);
}

export function widestLineWidth(text: string): number {
  let widest = 0;
  let start = 0;
  while (start <= text.length) {
    const end = text.indexOf("\n", start);
    const stop = end === -1 ? text.length : end;
    const width = terminalWidth(text.slice(start, stop));
    if (width > widest) widest = width;
    if (end === -1) break;
    start = end + 1;
  }
  return widest;
}

const rendererMeasures = new Set<(text: string) => number>();
const renderedWidths = new Map<string, number>();

export function registerRendererMeasure(measure: (text: string) => number): () => void {
  rendererMeasures.add(measure);
  renderedWidths.clear();
  return () => {
    rendererMeasures.delete(measure);
    renderedWidths.clear();
  };
}

function clusterColumns(segment: string): number {
  let width = runWidth(segment);
  if (/[\x00-\x1f\x7f]/.test(segment)) return 0;
  if (width > 0 && segment.length > 1) {
    const bases = segment.match(/\p{L}/gu)?.length ?? 0;
    if (bases > 1 || /\p{Mc}|\ufe0f/u.test(segment)) width = Math.max(width, 2);
    if (/\p{M}/u.test(segment)) width = Math.max(width, bases);
  }
  for (const measure of rendererMeasures) width = Math.max(width, measure(segment));
  return width;
}

function renderedRunWidth(run: string): number {
  const cached = renderedWidths.get(run);
  if (cached !== undefined) return cached;
  let width = 0;
  if (run.length === 1) width = clusterColumns(run);
  else {
    for (const { segment } of graphemes.segment(run)) {
      width += segment === run ? clusterColumns(segment) : renderedRunWidth(segment);
    }
  }
  if (run.length <= RUN_CACHE_MAX_LENGTH) {
    if (renderedWidths.size >= RUN_CACHE_LIMIT) renderedWidths.clear();
    renderedWidths.set(run, width);
  }
  return width;
}

export function renderColumns(text: string): number {
  const plain = text.includes("\x1b") ? text.replace(SGR, "") : text;
  return CONTROL_SEQUENCE_START.test(plain) ? terminalWidth(plain) : plainWidth(plain, renderedRunWidth);
}

function sgrEnd(text: string, start: number): number {
  if (text.charCodeAt(start) !== 0x1b || text.charCodeAt(start + 1) !== 0x5b) return -1;
  let index = start + 2;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code === 0x6d) return index + 1;
    if ((code < 0x30 || code > 0x39) && code !== 0x3b) return -1;
    index += 1;
  }
  return -1;
}

function hasUnsafeStyleBoundary(text: string): boolean {
  let at = text.indexOf("\x1b");
  while (at !== -1) {
    let end = sgrEnd(text, at);
    if (end === -1) {
      at = text.indexOf("\x1b", at + 1);
      continue;
    }
    for (let next = sgrEnd(text, end); next !== -1; next = sgrEnd(text, end)) end = next;
    const touchesEdge = at > 0 && end < text.length;
    if (touchesEdge && (!printableAscii(text.charCodeAt(at - 1)) || !printableAscii(text.charCodeAt(end)))) {
      return true;
    }
    at = text.indexOf("\x1b", end);
  }
  return false;
}

export function alignAnsiStyles(text: string): string {
  if (!text.includes("\x1b") || !/[^\x00-\x7f]/.test(text) || !hasUnsafeStyleBoundary(text)) return text;
  const plain = text.replace(SGR, "");
  const parts = graphemes.segment(plain);
  let removed = 0;
  let start = 0;
  let aligned = "";
  for (const match of text.matchAll(SGR)) {
    const offset = match.index - removed;
    const last = parts.containing(offset - 1);
    const end = last ? last.index + last.segment.length : offset;
    aligned += plain.slice(start, end) + match[0];
    removed += match[0].length;
    start = end;
  }
  return aligned + plain.slice(start);
}

export function graphemeSlice(text: string, start: number, end = text.length): string {
  if (start <= 0 && end >= text.length) return text;
  const segments = graphemes.segment(text);
  const first = segments.containing(start);
  const last = segments.containing(end);
  const from = first && first.index < start ? first.index + first.segment.length : start;
  return text.slice(from, last?.index ?? end);
}

export function clipToColumns(text: string, columns: number): string {
  if (columns <= 0) return "";
  if (/^[\x20-\x7e]*$/.test(text)) return text.slice(0, columns);
  let remaining = columns;
  for (const { segment, index } of graphemes.segment(text)) {
    remaining -= renderColumns(segment);
    if (remaining < 0) return text.slice(0, index);
  }
  return text;
}

export function clipEndText(text: string, columns: number): string {
  if (columns <= 0) return "";
  if (renderColumns(text) <= columns) return text;
  return `${clipToColumns(text, columns - 1)}…`;
}

export function padColumns(text: string, columns: number): string {
  const clipped = clipToColumns(text, columns);
  return clipped + " ".repeat(Math.max(0, columns - renderColumns(clipped)));
}

export function middleClipText(text: string, columns: number, headBudget = Math.floor((columns - 1) * 0.45)): string {
  if (columns < 1) return "";
  if (renderColumns(text) <= columns) return text;
  if (columns === 1) return "…";
  const head = clipToColumns(text, headBudget);
  let remaining = columns - 1 - renderColumns(head);
  const segments = graphemes.segment(text);
  let start = text.length;
  while (start > head.length) {
    const part = segments.containing(start - 1)!;
    remaining -= renderColumns(part.segment);
    if (remaining < 0) break;
    start = part.index;
  }
  return `${head}…${text.slice(start)}`;
}

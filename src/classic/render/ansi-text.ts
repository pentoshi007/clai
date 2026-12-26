import { alignAnsiStyles } from "../../ui-core/rendering/text-width.js";
import { layoutWidth, stripAnsi } from "./measure.js";

const RESET = "\x1b[0m";
// biome-ignore lint: ANSI escape sequences are intentional.
const ESCAPE_START = /\x1b/;

const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });

export function graphemes(text: string): string[] {
  const out: string[] = [];
  for (const part of segmenter.segment(text)) out.push(part.segment);
  return out;
}

interface Token {
  readonly kind: "escape" | "text";
  readonly value: string;
}

function csiEnd(text: string, end: number): number {
  while (end < text.length) {
    const code = text.charCodeAt(end);
    if (code >= 0x40 && code <= 0x7e) return end + 1;
    if (code < 0x20 || code > 0x3f) return end;
    end += 1;
  }
  return end;
}

function oscEnd(text: string, end: number): number {
  while (end < text.length) {
    const code = text.charCodeAt(end);
    if (code === 0x07) return end + 1;
    if (code === 0x1b && text.charCodeAt(end + 1) === 0x5c) return end + 2;
    end += 1;
  }
  return end;
}

function escapeEnd(text: string, index: number): number {
  let end = index + 1;
  const introducer = text[end];
  if (introducer === "[") {
    end = csiEnd(text, end + 1);
  } else if (introducer === "]") {
    end = oscEnd(text, end + 1);
  } else {
    end += 1;
  }
  return Math.min(end, text.length);
}

export function tokenize(text: string): Token[] {
  let escape = text.indexOf("\x1b");
  if (escape < 0) return text.length > 0 ? [{ kind: "text", value: text }] : [];
  const tokens: Token[] = [];
  let index = 0;
  while (escape >= 0) {
    if (escape > index) tokens.push({ kind: "text", value: text.slice(index, escape) });
    const end = escapeEnd(text, escape);
    tokens.push({ kind: "escape", value: text.slice(escape, end) });
    index = end;
    escape = text.indexOf("\x1b", index);
  }
  if (index < text.length) tokens.push({ kind: "text", value: text.slice(index) });
  return tokens;
}

function extendedColorArgs(codes: readonly number[], index: number): number {
  const mode = codes[index + 1];
  if (mode === 5) return 2;
  if (mode === 2) return 4;
  return 0;
}

export function hasOpenStyle(text: string): boolean {
  if (!text.includes("\x1b")) return false;
  let foreground = false;
  let background = false;
  let bold = false;
  let dim = false;
  let italic = false;
  let underline = false;
  let inverse = false;
  let hidden = false;
  let strike = false;

  for (const token of tokenize(text)) {
    if (token.kind !== "escape" || !token.value.endsWith("m")) continue;
    const body = token.value.slice(2, -1);
    const codes = body === "" ? [0] : body.split(";").map(Number);
    for (let index = 0; index < codes.length; index += 1) {
      const code = codes[index]!;
      if (!Number.isFinite(code)) continue;
      if (code === 38 || code === 48) {
        if (code === 38) foreground = true;
        else background = true;
        index += extendedColorArgs(codes, index);
        continue;
      }
      if (code === 0) {
        foreground = false;
        background = false;
        bold = false;
        dim = false;
        italic = false;
        underline = false;
        inverse = false;
        hidden = false;
        strike = false;
      } else if (code === 1) bold = true;
      else if (code === 2) dim = true;
      else if (code === 3) italic = true;
      else if (code === 4) underline = true;
      else if (code === 7) inverse = true;
      else if (code === 8) hidden = true;
      else if (code === 9) strike = true;
      else if (code === 22) {
        bold = false;
        dim = false;
      } else if (code === 23) italic = false;
      else if (code === 24) underline = false;
      else if (code === 27) inverse = false;
      else if (code === 28) hidden = false;
      else if (code === 29) strike = false;
      else if (code === 39) foreground = false;
      else if (code === 49) background = false;
      else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
        foreground = true;
      } else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
        background = true;
      }
    }
  }

  return foreground || background || bold || dim || italic || underline || inverse || hidden || strike;
}

function sgrCodes(sequence: string): number[] | undefined {
  if (!sequence.startsWith("\x1b[") || !sequence.endsWith("m")) return undefined;
  const body = sequence.slice(2, -1);
  return body === "" ? [0] : body.split(";").map(Number);
}

function sgrCloses(codes: readonly number[]): Set<number> {
  const closed = new Set<number>();
  for (let index = 0; index < codes.length; index += 1) {
    const code = codes[index]!;
    if (code === 38 || code === 48) {
      index += extendedColorArgs(codes, index);
      continue;
    }
    if (code === 0 || code === 22 || code === 27 || code === 39 || code === 49) closed.add(code);
  }
  return closed;
}

function sgrOpens(codes: readonly number[]): Set<number> {
  const opened = new Set<number>();
  for (let index = 0; index < codes.length; index += 1) {
    const code = codes[index]!;
    if (code === 38 || code === 48) {
      opened.add(code === 38 ? 39 : 49);
      index += extendedColorArgs(codes, index);
    } else if (code === 1 || code === 2) opened.add(22);
    else if (code === 7) opened.add(27);
    else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) opened.add(39);
    else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) opened.add(49);
  }
  return opened;
}

export function reopenAfterResets(text: string, open: string): string {
  if (open === "" || !ESCAPE_START.test(text)) return text;
  const owned = new Set<number>();
  for (const token of tokenize(open)) {
    const codes = token.kind === "escape" ? sgrCodes(token.value) : undefined;
    if (codes) for (const code of sgrOpens(codes)) owned.add(code);
  }
  let out = "";
  for (const token of tokenize(text)) {
    out += token.value;
    const codes = token.kind === "escape" ? sgrCodes(token.value) : undefined;
    if (!codes) continue;
    const closed = sgrCloses(codes);
    if (closed.has(0) || [...closed].some((code) => owned.has(code))) out += open;
  }
  return out;
}

export function sealStyle(text: string): string {
  return hasOpenStyle(text) ? `${text}${RESET}` : text;
}

const TAB_WIDTH = 8;

export function expandTabs(source: string, tabWidth = TAB_WIDTH): string {
  const text = alignAnsiStyles(source);
  if (!text.includes("\t")) return text;
  let out = "";
  let column = 0;
  for (const token of tokenize(text)) {
    if (token.kind === "escape") {
      out += token.value;
      continue;
    }
    for (const grapheme of graphemes(token.value)) {
      if (grapheme === "\t") {
        const padding = tabWidth - (column % tabWidth);
        out += " ".repeat(padding);
        column += padding;
        continue;
      }
      out += grapheme;
      column += layoutWidth(grapheme);
    }
  }
  return out;
}

export function clipToWidth(source: string, max: number, suffix = ""): string {
  if (max <= 0) return "";
  const text = expandTabs(source);
  if (layoutWidth(text) <= max) return sealStyle(text);
  const suffixWidth = layoutWidth(suffix);
  const budget = Math.max(0, max - suffixWidth);
  let out = "";
  let used = 0;
  let truncated = false;
  for (const token of tokenize(text)) {
    if (token.kind === "escape") {
      out += token.value;
      continue;
    }
    for (const grapheme of graphemes(token.value)) {
      const width = layoutWidth(grapheme);
      if (used + width > budget) {
        truncated = true;
        break;
      }
      out += grapheme;
      used += width;
    }
    if (truncated) break;
  }
  return `${sealStyle(out)}${suffix}`;
}

export function sliceFromColumn(source: string, start: number): string {
  if (start <= 0) return sealStyle(expandTabs(source));
  let out = "";
  let used = 0;
  for (const token of tokenize(expandTabs(source))) {
    if (token.kind === "escape") {
      out += token.value;
      continue;
    }
    for (const grapheme of graphemes(token.value)) {
      const width = layoutWidth(grapheme);
      if (used >= start) out += grapheme;
      else if (used + width > start) out += " ".repeat(used + width - start);
      used += width;
    }
  }
  return sealStyle(out);
}

export function padToWidth(text: string, width: number): string {
  const deficit = width - layoutWidth(text);
  return deficit > 0 ? `${text}${" ".repeat(deficit)}` : text;
}

export function middleClipPlain(text: string, max: number, ellipsis = "…"): string {
  if (max <= 0) return "";
  if (layoutWidth(text) <= max) return text;
  const marker = layoutWidth(ellipsis);
  if (max <= marker) return clipToWidth(text, max, "");
  const keep = max - marker;
  const head = Math.ceil(keep * 0.6);
  const tail = Math.floor(keep * 0.4);
  const headText = clipToWidth(text, head, "");
  let tailText = "";
  let used = 0;
  for (const grapheme of graphemes(text).reverse()) {
    const width = layoutWidth(grapheme);
    if (used + width > tail) break;
    tailText = grapheme + tailText;
    used += width;
  }
  return `${headText}${ellipsis}${tailText}`;
}

export function padStartToWidth(text: string, width: number): string {
  const deficit = width - layoutWidth(text);
  return deficit > 0 ? `${" ".repeat(deficit)}${text}` : text;
}

export function alignEnds(
  left: string,
  right: string,
  width: number,
  ellipsis: string,
): string {
  if (width <= 0) return "";
  if (right.length === 0) return clipToWidth(left, width, ellipsis);
  const rightWidth = layoutWidth(right);
  if (rightWidth + 2 > width) return clipToWidth(left, width, ellipsis);
  const leftBudget = width - rightWidth - 1;
  const clipped = clipToWidth(left, leftBudget, ellipsis);
  return `${padToWidth(clipped, leftBudget)} ${right}`;
}

export function plainText(text: string): string {
  return stripAnsi(text);
}

export function trimTrailingSpaces(text: string): string {
  const lastEscape = text.lastIndexOf("\x1b");
  if (lastEscape === -1) return text.replace(/[ \t]+$/, "");
  const tail = text.slice(lastEscape);
  const closeAt = tail.search(/[A-Za-z]/);
  if (closeAt === -1) return text;
  const head = text.slice(0, lastEscape + closeAt + 1);
  return `${head}${tail.slice(closeAt + 1).replace(/[ \t]+$/, "")}`;
}

export function joinSeparated(
  parts: readonly (string | undefined)[],
  separator: string,
): string {
  return parts.filter((part): part is string => Boolean(part)).join(separator);
}

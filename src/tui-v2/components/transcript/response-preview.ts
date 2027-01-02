import { graphemeSlice } from "../../../ui-core/rendering/text-width.js";
import { sanitizeDisplayText } from "../../../ui-core/rendering/sanitize-display.js";
import type { TranscriptMatch } from "../../../ui-core/state/transcript-search.js";

const INLINE_CHARS = 32_768;
const INLINE_LINES = 1_024;
const INLINE_LINE_CHARS = 8_192;
const EXCERPT_CHARS = 384;
const EXCERPT_LINES = 5;
const CHUNK_LINES = 200;
const CHUNK_CHARS = 16_384;

export function fitsInlineResponse(text: string): boolean {
  if (text.length > INLINE_CHARS) return false;
  if (text.length < INLINE_LINES) return true;
  let offset = 0;
  for (let line = 0; line < INLINE_LINES; line += 1) {
    const end = text.indexOf("\n", offset);
    if (end < 0) return text.length - offset <= INLINE_LINE_CHARS;
    if (end - offset > INLINE_LINE_CHARS) return false;
    offset = end + 1;
  }
  return false;
}

function cleanExcerpt(text: string): string {
  return sanitizeDisplayText(text.replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, ""));
}

export function responseEdges(text: string): { head: string; tail: string } {
  const head = graphemeSlice(text, 0, EXCERPT_CHARS).split("\n", EXCERPT_LINES).join("\n");
  const tail = graphemeSlice(text, Math.max(0, text.length - EXCERPT_CHARS)).trimEnd().split("\n").slice(-EXCERPT_LINES).join("\n");
  return { head: cleanExcerpt(head).trimEnd(), tail: cleanExcerpt(tail).trimStart() };
}

function linePieces(line: string): string[] {
  const pieces: string[] = [];
  let start = 0;
  while (line.length - start > CHUNK_CHARS) {
    const split = start + CHUNK_CHARS - Number(/[\uD800-\uDBFF]/.test(line[start + CHUNK_CHARS - 1]!));
    pieces.push(line.slice(start, split));
    start = split;
  }
  pieces.push(line.slice(start));
  return pieces;
}

export function responseChunks(text: string): string[] {
  const chunks: string[] = [];
  let lines: string[] = [];
  let size = 0;
  for (const line of sanitizeDisplayText(text).split("\n")) {
    for (const piece of linePieces(line)) {
      if (lines.length === CHUNK_LINES || size + piece.length > CHUNK_CHARS) {
        chunks.push(lines.join("\n"));
        lines = [];
        size = 0;
      }
      lines.push(piece);
      size += piece.length + 1;
    }
  }
  chunks.push(lines.join("\n"));
  return chunks;
}

export function responseSearchExcerpt(text: string, matches: readonly TranscriptMatch[], index: number): string {
  const match = matches[index]!;
  const previous = matches[index - 1];
  const next = matches[index + 1];
  const start = Math.max(match.start - 80, previous?.itemId === match.itemId ? previous.end : 0);
  const end = Math.min(start + EXCERPT_CHARS, next?.itemId === match.itemId ? next.start : text.length);
  const before = text.slice(start, match.start);
  const context = graphemeSlice(text, start + before.lastIndexOf("\n") + 1, end);
  return cleanExcerpt(context.split("\n", EXCERPT_LINES).join("\n")).trimEnd();
}

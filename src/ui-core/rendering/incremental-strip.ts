
import { DSML_COMPLETE_CONTAINER_SRC } from "../../agent/parser/dsml.js";
import { readTurnEndMarkup } from "../../agent/parser/assistant-markup.js";
import { namedToolSpans, pendingNamedHeader, withoutNamedTools, type NamedToolSpan } from "../../agent/parser/named-tools.js";
import { detachedArgumentStart } from "../../agent/parser/detached-arguments.js";
import { LEAKED_SURFACE_DIRTY_RE } from "../../agent/parser/leaked-tool-surface.js";
import { scanSqml, type SqmlState } from "../../agent/parser/sqml.js";
import { stripToolCallSurfaces } from "./strip-tool-surfaces.js";

export interface StripStream {
  readonly stableText: string;
  readonly rawTail: string;
  readonly text: string;
  readonly clean: boolean;
  readonly sqml?: SqmlState;
}

export const EMPTY_STRIP_STREAM: StripStream = {
  stableText: "",
  rawTail: "",
  text: "",
  clean: true,
};

const TAIL_FLUSH_CHARS = 4_096;

const DIRTY = /[`<{]|\[tool|turn[._]end(?:\s*[({\n])|\bto\s*=\s*["']?(?:functions\.)?[\w.]*?\s+code\s*:|tool_call\s*\(|invoke_tool\s*\(|[ \t]\n|\n\n\n/i;

const OVERLAP = 16;

function flushBoundary(text: string, limit: number): number {
  const newline = text.lastIndexOf("\n", limit);
  if (newline >= 0) {
    let end = newline + 1;
    while (end < text.length && text[end] === "\n") end += 1;
    if (end < text.length) return end;
  }
  let cut = limit + 1;
  while (cut > 0 && (text[cut - 1] === " " || text[cut - 1] === "\t")) cut -= 1;
  return cut > 0 && cut < text.length ? cut : -1;
}

const SURFACES_BEFORE_DSML =
  /```(?:tool|json\s*tool)\b[^\n]*\n[\s\S]*?```|<tool_call\b(?!:)[^>]*>[\s\S]*?<\/tool_call>|<tool_calls:([A-Za-z0-9_-]+)>[\s\S]*?<\/tool_calls:\1>|<tool_call:([A-Za-z0-9_-]+)>[\s\S]*?<\/tool_call:\2>/;
const SURFACES_AFTER_DSML =
  /<[|｜]+tool[_▁]calls[_▁]begin[|｜]+>[\s\S]*?<[|｜]+tool[_▁]calls[_▁]end[|｜]+>|<\|tool_calls_section_begin\|>[\s\S]*?<\|tool_calls_section_end\|>|<\|tool_call_begin\|>[\s\S]*?<\|tool_call_end\|>|<[|｜]+open[|｜]+>?tools\b[\s\S]*?<[|｜]+close[|｜]+>?tools(?:\s*>|(?=\s*\n))|<[|｜]+open[|｜]+>?call\b[\s\S]*?<[|｜]+close[|｜]+>?call(?:\s*>|(?=\s*\n))|(?:^|\s)to\s*=\s*["']?(?:functions\.)?[\w.]*?\s+code\s*:\s*(?:```(?:json)?\s*)?\{[\s\S]*?\}(?:\s*```)?/;
const COMPLETE_SURFACE = new RegExp(
  `${SURFACES_BEFORE_DSML.source}|${DSML_COMPLETE_CONTAINER_SRC}|${SURFACES_AFTER_DSML.source}`,
  "gi",
);

const FENCE_WINDOW = 512;

function withheldTail(text: string): number {
  if (text.length === 0) return 0;
  const from = Math.max(0, text.length - FENCE_WINDOW);
  const newline = text.lastIndexOf("\n");
  if (newline >= from || from === 0) {
    let cursor = newline + 1;
    while (cursor < text.length && (text[cursor] === " " || text[cursor] === "\t")) {
      cursor += 1;
    }
    if (text.startsWith("```", cursor)) return text.length - (newline + 1);
  }
  let ticks = 0;
  while (ticks < 3 && text[text.length - 1 - ticks] === "`") ticks += 1;
  return ticks;
}

function visibleText(text: string): string {
  const withheld = pendingNamedHeader(text) || withheldTail(text);
  return withheld > 0 ? text.slice(0, text.length - withheld) : text;
}

function settleNamedSurface(
  stableText: string,
  rawTail: string,
  spans: readonly NamedToolSpan[],
): { stableText: string; rawTail: string } | undefined {
  const named = spans.at(-1)!;
  const after = rawTail.slice(named.end);
  if (!named.raw || !after.trim() || DIRTY.test(after)) return;
  const prefix = stripToolCallSurfaces(withoutNamedTools(rawTail.slice(0, named.end), spans));
  return { stableText, rawTail: prefix + after };
}

function settleCompletedSurfaces(
  stableText: string,
  rawTail: string,
): { stableText: string; rawTail: string } | undefined {
  const spans = namedToolSpans(rawTail);
  if (spans.length) return settleNamedSurface(stableText, rawTail, spans);
  COMPLETE_SURFACE.lastIndex = 0;
  let end = -1;
  for (;;) {
    const match = COMPLETE_SURFACE.exec(rawTail);
    if (!match) break;
    end = match.index + match[0].length;
  }
  if (end < 0) return undefined;
  const strippedPrefix = stripToolCallSurfaces(rawTail.slice(0, end));
  let keep = strippedPrefix.length;
  while (keep > 0 && /\s/.test(strippedPrefix[keep - 1]!)) keep -= 1;
  const remainder = strippedPrefix.slice(keep) + rawTail.slice(end);
  if (DIRTY.test(remainder)) return undefined;
  return {
    stableText: stableText + strippedPrefix.slice(0, keep),
    rawTail: remainder,
  };
}

function pushSettled(settled: {
  stableText: string;
  rawTail: string;
}): { stream: StripStream; text: string } {
  const text = settled.stableText + settled.rawTail;
  return {
    stream: { ...settled, text, clean: true },
    text: visibleText(text),
  };
}

export function pushStripChunk(
  stream: StripStream,
  chunk: string,
): { stream: StripStream; text: string } {
  if (!stream.sqml && !chunk.includes("<")) return pushVisibleChunk(stream, chunk);
  const { text, state } = scanSqml(chunk, stream.sqml);
  const pushed = pushVisibleChunk(stream, text);
  if (!state) return pushed;
  return { stream: { ...pushed.stream, sqml: state }, text: pushed.text };
}

function pushFilteredChunk(stableText: string, rawTail: string): { stream: StripStream; text: string } {
  const fragment = detachedArgumentStart(rawTail, true);
  const tail = rawTail.slice(0, fragment);
  const end = readTurnEndMarkup(tail);
  if (!end && fragment === undefined) {
    const settled = settleCompletedSurfaces(stableText, rawTail);
    if (settled) return pushSettled(settled);
  }
  let visible = tail;
  if (end) visible = end.prose || (stableText ? "" : end.answer);
  const text = stableText + stripToolCallSurfaces(visible);
  return { stream: { stableText, rawTail, text, clean: false }, text: visibleText(text) };
}

function pushVisibleChunk(
  stream: StripStream,
  chunk: string,
): { stream: StripStream; text: string } {
  let rawTail = stream.rawTail + chunk;
  let stableText = stream.stableText;
  if (!stream.clean || DIRTY.test(stream.rawTail.slice(-OVERLAP) + chunk) || LEAKED_SURFACE_DIRTY_RE.test(rawTail)) {
    return pushFilteredChunk(stableText, rawTail);
  }
  if (rawTail.length > TAIL_FLUSH_CHARS && !pendingNamedHeader(rawTail)) {
    const cut = flushBoundary(rawTail, rawTail.length - 1);
    if (cut > 0) {
      stableText += rawTail.slice(0, cut);
      rawTail = rawTail.slice(cut);
    }
  }
  const text = stream.text + chunk;
  return { stream: { stableText, rawTail, text, clean: true }, text: visibleText(text) };
}

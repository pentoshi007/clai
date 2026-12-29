import { graphemeSlice } from "./text-width.js";

export const LIVE_THINKING_TAIL_CHARS = 2_000;

export function liveThinkingTail(
  content: string,
  limit = LIVE_THINKING_TAIL_CHARS,
): string {
  if (content.length <= limit) return content;
  const slice = graphemeSlice(content, content.length - limit);
  const newline = slice.indexOf("\n");
  const aligned = newline >= 0 && newline < 200 ? slice.slice(newline + 1) : slice;
  return `…\n${aligned}`;
}

import { DSML_ANY_RE } from "../../agent/parser/dsml.js";
import { SQML_MARKER_RE } from "../../agent/parser/sqml.js";
import { readTurnEndMarkup } from "../../agent/parser/assistant-markup.js";
import { NAMED_TOOL_MARKER } from "../../agent/parser/named-tools.js";
import { stripToolCallSurfaces } from "./strip-tool-surfaces.js";

const SURFACE_OPENERS = [
  "<|DSML",
  "<｜DSML",
  "```tool",
  "```json tool",
  "<tool_call",
  "\ntool_call(",
  "\ninvoke_tool(",
  "<|tool_calls_section_begin|>",
  "<|tool_call_begin|>",
  "<|tool▁calls▁begin|>",
  "<｜tool▁calls▁begin｜>",
  "<｜tool▁call▁begin｜>",
  "<｜tool▁sep｜>",
];

function hasToolSurface(content: string): boolean {
  return SURFACE_OPENERS.some((opener) => content.includes(opener))
    || DSML_ANY_RE.test(content)
    || SQML_MARKER_RE.test(content)
    || NAMED_TOOL_MARKER.test(content)
    || Boolean(readTurnEndMarkup(content));
}

export function liveThinkingDisplay(
  content: string,
  limit = LIVE_THINKING_TAIL_CHARS,
): string {
  if (!hasToolSurface(content)) {
    return liveThinkingTail(content, limit);
  }
  const stripped = stripToolCallSurfaces(content);
  if (!stripped.trim()) return "…";
  return liveThinkingTail(stripped, limit);
}

export function liveThinkingFull(content: string): string {
  if (!hasToolSurface(content)) {
    return content;
  }
  const stripped = stripToolCallSurfaces(content);
  if (!stripped.trim()) return "…";
  return stripped;
}

export const LIVE_COMPACTION_HEAD_CHARS = 1_500;
export const LIVE_COMPACTION_TAIL_CHARS = 2_500;

export function liveCompactionHeadTail(
  content: string,
  headLimit = LIVE_COMPACTION_HEAD_CHARS,
  tailLimit = LIVE_COMPACTION_TAIL_CHARS,
): string {
  if (content.length <= headLimit + tailLimit) return content;
  const rawHead = graphemeSlice(content, 0, headLimit);
  const headBreak = rawHead.lastIndexOf("\n");
  const head = headBreak > headLimit / 2 ? rawHead.slice(0, headBreak) : rawHead;
  const rawTail = graphemeSlice(content, content.length - tailLimit);
  const tailBreak = rawTail.indexOf("\n");
  const tail = tailBreak >= 0 && tailBreak < 200 ? rawTail.slice(tailBreak + 1) : rawTail;
  return `${head}\n\n… streaming middle omitted …\n\n${tail}`;
}

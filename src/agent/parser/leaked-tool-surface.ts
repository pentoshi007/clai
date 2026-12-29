import { extractBalancedJson } from "./xml-protocol.js";

export const TOOL_HEADER_NAME =
  "(?:shell[_.](?:exec|jobs|tail|stop|wait)|terminal[_.](?:start|send|read|status|list|close)|fs[_.](?:read|write|writeMany|write_many|edit|replaceLines|replace_lines|append|delete)|web[_.](?:fetch|search)|pdf[_.]read|image[_.](?:view|ocr)|plan[_.](?:create|update|clear)|task[_.](?:add|move|update)|job[_.]read|user[_.]ask|mcp[_.](?:list|tools|call|enable|connect|login|add|search|execute)|rea[_.]manage|skill[_.](?:list|load)|creds[_.](?:list|get)|instructions[_.]record|subagent[_.](?:start|wait))";

const LEAKED_HEADER_NAME = `(?:tool|tool_call|tool_result|str_replace_editor|${TOOL_HEADER_NAME})`;

const BARE_TOOL_JSON_RE = new RegExp(
  `(^|\\n)[ \\t]*(${LEAKED_HEADER_NAME})[ \\t]*\\r?\\n[ \\t]*\\{`,
  "gim",
);

const STANDALONE_MARKER_RE = new RegExp(
  `(?:^|\\n)[ \\t]*(?:tool_call|str_replace_editor)[ \\t]*(?=\\r?\\n|$)`,
  "gim",
);

const STRAY_CLOSER_RE = /<\/(tool_call|tool_calls|function_calls|invoke|function|parameter)>/gi;
const TRAILING_BARE_TOOL_RE = new RegExp(
  `(?:^|\\n)[ \\t]*${LEAKED_HEADER_NAME}[ \\t]*\\r?\\n[ \\t]*\\{[\\s\\S]*$`,
  "i",
);

export const LEAKED_SURFACE_DIRTY_RE = new RegExp(
  `(?:^|\\n)[ \\t]*${LEAKED_HEADER_NAME}[ \\t]*\\r?\\n[ \\t]*\\{`,
  "i",
);

function isInsideInlineCode(text: string, offset: number): boolean {
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
  const line = text.slice(lineStart, offset);
  let openLen = 0;
  for (const match of line.matchAll(/`+/g)) {
    const len = match[0].length;
    if (openLen === 0) openLen = len;
    else if (len === openLen) openLen = 0;
  }
  return openLen > 0;
}

function hasOpenFence(text: string, offset: number): boolean {
  const lines = text.slice(0, offset).split("\n");
  let fence: { char: string; len: number } | undefined;
  for (const line of lines) {
    const match = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (!match) continue;
    const marker = match[1]!;
    if (!fence) fence = { char: marker[0]!, len: marker.length };
    else if (marker[0] === fence.char && marker.length >= fence.len && !match[2]!.trim()) fence = undefined;
  }
  return Boolean(fence);
}

export function isInsideCode(text: string, offset: number): boolean {
  return hasOpenFence(text, offset) || isInsideInlineCode(text, offset);
}

function hasMatchingOpener(text: string, tag: string, offset: number): boolean {
  const opener = new RegExp(`<${tag}(?=[\\s>/=])`, "gi");
  for (const match of text.matchAll(opener)) {
    if (match.index >= offset) break;
    if (!isInsideCode(text, match.index)) return true;
  }
  return false;
}

interface BareToolBlock {
  readonly headerStart: number;
  readonly end: number;
  readonly name: string;
  readonly closedByToolTag: boolean;
}

function bareToolBlocks(text: string): BareToolBlock[] {
  const blocks: BareToolBlock[] = [];
  for (const match of text.matchAll(BARE_TOOL_JSON_RE)) {
    const headerStart = match.index + match[1]!.length;
    if (isInsideCode(text, headerStart)) continue;
    const braceStart = match.index + match[0].length - 1;
    const json = extractBalancedJson(text.slice(braceStart));
    if (!json) continue;
    let end = braceStart + json.length;
    const closer = /^[ \t]*\r?\n?[ \t]*<\/tool_call>/i.exec(text.slice(end));
    const closedByToolTag = Boolean(closer && !hasMatchingOpener(text, "tool_call", end));
    if (closer && closedByToolTag) end += closer[0].length;
    blocks.push({ headerStart, end, name: match[2]!.toLowerCase(), closedByToolTag });
  }
  return blocks;
}

function earliestStandaloneMarker(text: string, limit: number): number | undefined {
  for (const match of text.matchAll(STANDALONE_MARKER_RE)) {
    const start = match[0].startsWith("\n") ? match.index + 1 : match.index;
    if (start >= limit) break;
    if (!isInsideCode(text, start)) return start;
  }
  return undefined;
}

export function findLeakedSimulationStart(text: string): number | undefined {
  const blocks = bareToolBlocks(text);
  const confirmed = blocks.some(
    (block) => block.name === "tool_result" || block.closedByToolTag,
  );
  if (!confirmed) return undefined;
  const firstBlockStart = blocks[0]!.headerStart;
  const markerStart = earliestStandaloneMarker(text, firstBlockStart);
  return markerStart !== undefined ? markerStart : firstBlockStart;
}

export function stripUnmatchedToolClosers(text: string): string {
  if (!text.includes("</")) return text;
  let out = "";
  let cursor = 0;
  for (const match of text.matchAll(STRAY_CLOSER_RE)) {
    const tag = match[1]!.toLowerCase();
    if (isInsideCode(text, match.index) || hasMatchingOpener(text, tag, match.index)) continue;
    out += text.slice(cursor, match.index);
    cursor = match.index + match[0].length;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

export function stripBareLeakedToolBlocks(text: string): string {
  const simulationStart = findLeakedSimulationStart(text);
  if (simulationStart !== undefined) {
    return text.slice(0, simulationStart).replace(/[ \t]+\n?$/, "");
  }
  const blocks = bareToolBlocks(text);
  let out = "";
  let cursor = 0;
  for (const block of blocks) {
    if (block.headerStart < cursor) continue;
    out += text.slice(cursor, block.headerStart);
    cursor = block.end;
  }
  const merged = cursor === 0 ? text : out + text.slice(cursor);
  const trailing = TRAILING_BARE_TOOL_RE.exec(merged);
  if (!trailing) return merged;
  const start = trailing[0].startsWith("\n") ? trailing.index + 1 : trailing.index;
  return isInsideCode(merged, start) ? merged : merged.slice(0, start);
}

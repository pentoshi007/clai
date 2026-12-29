import { isInsideCode, TOOL_HEADER_NAME } from "./leaked-tool-surface.js";
import { extractBalancedJson } from "./xml-protocol.js";

const BRACKET = /\[tool(?:[ _]?calls?)?\s*[:=]\s*["']?([a-z][\w.]*)["']?(?:\s*·\s*([\w.:-]+))?\s*\]/i;
const TAG = new RegExp(`<(${TOOL_HEADER_NAME})\\s*>|<tool_call\\s+name=["']([\\w.]+)["']\\s*>`, "i");
const RESULT = /\[tool results?\s*[:\]]/i;
const PARTIAL = `\\[tool(?:[ _]?calls?)?\\s*[:=]|<${TOOL_HEADER_NAME}\\s*$`;
const HEADER = new RegExp(`(?:^|(?<=[\\s>:.!?]))(?:${BRACKET.source}|${TAG.source}|(${RESULT.source})|${PARTIAL})`, "gi");
export const NAMED_TOOL_MARKER = new RegExp(`${HEADER.source}|</${TOOL_HEADER_NAME}\\s*>`, "i");
const TRAILING_CLOSE = new RegExp(`</${TOOL_HEADER_NAME}\\s*>`, "gi");

export interface NamedToolSpan {
  index: number;
  end: number;
  name: string;
  id?: string | undefined;
  raw: string | undefined;
  simulated?: boolean;
}

function readBody(text: string, start: number, tag: string | undefined) {
  const prefix = /^\s*(```(?:json)?\s*)?/i.exec(text.slice(start))!;
  const offset = start + prefix[0].length;
  const raw = text[offset] === "{" ? extractBalancedJson(text.slice(offset)) : undefined;
  if (!raw) return { end: text.length, raw: undefined };
  let end = offset + raw.length;
  if (prefix[1]) {
    const fence = /^\s*```/.exec(text.slice(end));
    if (!fence) return { end: text.length, raw: undefined };
    end += fence[0].length;
  }
  if (!tag) return { end, raw };
  const close = /^\s*<\/([\w.]+)\s*>/.exec(text.slice(end));
  if (close?.[1]?.toLowerCase() !== tag.toLowerCase()) return { end: text.length, raw: undefined };
  return { end: end + close[0].length, raw };
}

export function insideToolData(text: string, index: number): boolean {
  if (isInsideCode(text, index)) return true;
  const line = text.slice(text.lastIndexOf("\n", index - 1) + 1, index);
  if (!line.includes('"')) return false;
  return (line.replace(/\\./g, "").match(/"/g)?.length ?? 0) % 2 !== 0;
}

function inlineMention(text: string, start: number, end: number): boolean {
  if (!/^[ \t]+\w/.test(text.slice(end))) return false;
  return Boolean(text.slice(text.lastIndexOf("\n", start - 1) + 1, start).trim());
}

export function namedToolSpans(text: string): NamedToolSpan[] {
  const spans: NamedToolSpan[] = [];
  HEADER.lastIndex = 0;
  for (let match; (match = HEADER.exec(text));) {
    const { index } = match;
    if (insideToolData(text, index)) continue;
    const [, bracket, id, direct, named, result] = match;
    const name = bracket ?? direct ?? named;
    if (!name) {
      spans.push({ index, end: text.length, name: "", raw: undefined, simulated: Boolean(result) });
      break;
    }
    if (inlineMention(text, index, HEADER.lastIndex)) continue;
    const body = readBody(text, HEADER.lastIndex, named ? "tool_call" : direct);
    spans.push({ index, name, id, ...body });
    HEADER.lastIndex = body.end;
  }
  return spans;
}

export function withoutNamedTools(text: string, spans: readonly NamedToolSpan[], mask = false): string {
  let out = "";
  let cursor = 0;
  for (const { index, end } of spans) {
    out += text.slice(cursor, index);
    if (mask) out += " ".repeat(end - index);
    cursor = end;
  }
  return cursor ? out + text.slice(cursor) : text;
}

export function stripNamedTools(text: string): string {
  if (!text.includes("[") && !text.includes("<")) return text;
  const prose = withoutNamedTools(text, namedToolSpans(text));
  const visible = prose === text ? text : prose.trimEnd();
  if (!visible.includes("</")) return visible;
  return visible.replace(TRAILING_CLOSE, (tag, offset: number) => insideToolData(visible, offset) ? tag : "");
}

export function pendingNamedHeader(text: string): number {
  const tail = text.slice(-40);
  const line = tail.slice(tail.lastIndexOf("\n") + 1).trimStart();
  if (line && "turn.end".startsWith(line.trimEnd().toLowerCase().replace("_", "."))) return line.length;
  const start = Math.max(tail.lastIndexOf("["), tail.lastIndexOf("<"));
  if (start < 0) return 0;
  const fragment = tail.slice(start).toLowerCase();
  if (fragment.startsWith("<")) return /^<\/?[a-z][\w.]*$/.test(fragment) ? fragment.length : 0;
  const partial = ["[tool calls", "[tool_calls", "[toolcalls", "[tool results"].some(label => label.startsWith(fragment));
  return partial || /^\[tool(?:[ _]?calls?)?\s*$/.test(fragment) ? fragment.length : 0;
}

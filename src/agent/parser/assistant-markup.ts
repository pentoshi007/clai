import { isTurnEndReason, type TurnEndReason } from "../../tools/turn-end.js";
import { hasSqmlCall, SQML_MARKER_RE, stripSqml } from "./sqml.js";
import { extractBalancedJson } from "./xml-protocol.js";
import { detachedArgumentStart, detachedHeredocStart } from "./detached-arguments.js";

const TURN_END = /(?:^|\s)\\?<turn[._]end(?=\s|$)/i;
const ATTRIBUTE = /\s+(answer|reason)\s*=\s*(?:"((?:[^"\\]|\\[\s\S])*)"|'((?:[^'\\]|\\[\s\S])*)')/iy;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeAttribute(value: string): string {
  return value.replace(/\\(["'])/g, "$1").replace(/&(amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi, (entity, key: string) => {
    if (!key.startsWith("#")) return ENTITIES[key.toLowerCase()] ?? entity;
    const point = key[1]?.toLowerCase() === "x" ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : entity;
  });
}

interface TurnEndMarkup {
  readonly prose: string;
  readonly answer: string;
  readonly reason?: TurnEndReason;
}

export function readTurnEndMarkup(text: string): TurnEndMarkup | undefined {
  if (!text.includes("<")) return undefined;
  const start = TURN_END.exec(text);
  if (!start) return undefined;
  const prose = text.slice(0, start.index).trimEnd();
  if ((prose.match(/^[ \t]*(?:\x60{3,}|~{3,})/gm)?.length ?? 0) % 2) return undefined;
  const incomplete = { prose, answer: "" };
  const source = text.trimEnd();
  let cursor = start.index + start[0].length;
  const first = /^\s*(\w+)/.exec(source.slice(cursor))?.[1]?.toLowerCase();
  if (first && !"reason".startsWith(first) && !"answer".startsWith(first)) return undefined;
  if (!source.includes("/>", cursor)) return incomplete;
  const attributes = new Map<string, string>();
  while (attributes.size < 2) {
    ATTRIBUTE.lastIndex = cursor;
    const match = ATTRIBUTE.exec(source);
    if (!match) break;
    const name = match[1]!.toLowerCase();
    if (attributes.has(name)) return incomplete;
    attributes.set(name, decodeAttribute(match[2] ?? match[3] ?? ""));
    cursor = ATTRIBUTE.lastIndex;
  }
  const closing = source.slice(cursor).trimStart();
  if (!closing.startsWith("/>")) return incomplete;
  const trailing = closing.slice(2).trim();
  const reason = attributes.get("reason");
  const answer = attributes.get("answer")?.trim() ?? "";
  return {
    prose: [prose, trailing].filter(Boolean).join("\n"),
    answer,
    ...(isTurnEndReason(reason) ? { reason } : {}),
  };
}

export function assistantMarkupText(text: string): string {
  const visible = stripSqml(text.slice(0, detachedArgumentStart(text)));
  const end = readTurnEndMarkup(visible);
  if (!end) return visible;
  const prose = end.prose || end.answer;
  return prose.slice(0, detachedHeredocStart(prose));
}

function markupOutsideJson(text: string): string {
  let result = "";
  let cursor = 0;
  for (;;) {
    const start = text.indexOf("{", cursor);
    if (start < 0) break;
    const json = extractBalancedJson(text.slice(start));
    if (!json) break;
    result += text.slice(cursor, start);
    try {
      JSON.parse(json);
      result += "{}";
    } catch {
      result += json;
    }
    cursor = start + json.length;
  }
  return result + text.slice(cursor);
}

export function toolInputText(text: string): string {
  text = text.slice(0, detachedArgumentStart(text));
  if (!text.includes("<") || (!SQML_MARKER_RE.test(text) && !TURN_END.test(text))) return text;
  const markup = markupOutsideJson(text);
  if (hasSqmlCall(markup)) return "";
  if (!TURN_END.test(markup)) return text;
  return readTurnEndMarkup(text)?.prose ?? text;
}

import { hasSqmlCall, SQML_MARKER_RE, stripSqml } from "./sqml.js";
import { extractBalancedJson } from "./xml-protocol.js";
import { detachedArgumentStart, detachedHeredocStart } from "./detached-arguments.js";
import { resolveTurnEndReason } from "../turn-end-reasons.js";
import { namedToolSpans, stripNamedTools, withoutNamedTools } from "./named-tools.js";
import { readTurnEndMarkup, type TurnEndMarkup } from "./turn-markup.js";

export { readTurnEndMarkup } from "./turn-markup.js";

function mergedTurnProse(end: TurnEndMarkup): string {
  if (!end.prose) return end.answer;
  if (!end.answer || resolveTurnEndReason(end.reason)) return end.prose;
  if (end.prose === end.answer || end.prose.endsWith(end.answer)) return end.prose;
  return `${end.prose}\n${end.answer}`;
}

export function assistantMarkupText(text: string): string {
  const visible = stripSqml(stripNamedTools(text));
  const end = readTurnEndMarkup(visible);
  if (!end) return visible.slice(0, detachedArgumentStart(visible));
  const prose = mergedTurnProse(end);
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

export function readToolInput(text: string) {
  const markup = SQML_MARKER_RE.test(text) || /turn[._]end/i.test(text) ? markupOutsideJson(text) : text;
  const blocked = hasSqmlCall(markup);
  const end = !blocked && /turn[._]end/i.test(markup) ? readTurnEndMarkup(text) : undefined;
  const prose = blocked ? "" : end?.prose ?? text;
  const spans = namedToolSpans(prose);
  const masked = withoutNamedTools(prose, spans, true);
  return { source: masked.slice(0, detachedArgumentStart(masked)), spans, end };
}

export function toolInputText(text: string): string {
  return readToolInput(text).source;
}

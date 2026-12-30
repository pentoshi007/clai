import { insideToolData } from "./named-tools.js";
import { extractBalancedJson } from "./xml-protocol.js";

const OPEN = /\\?<turn[._]end(?=[\s/>]|$)|(?:^|\n)[ \t]*turn[._]end(?=\s*\(|\s*\{)/gi;
const CLOSE = /\\?<\/turn[._]end\s*>/gi;
const ATTRIBUTE = /\s+(answer|reason|summary)\s*=\s*(?:"((?:[^"\\]|\\[\s\S])*)"|'((?:[^'\\]|\\[\s\S])*)')/iy;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeAttribute(value: string): string {
  return value.replace(/\\(["'])/g, "$1").replace(/&(amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi, (entity, key: string) => {
    if (!key.startsWith("#")) return ENTITIES[key.toLowerCase()] ?? entity;
    const point = key[1]?.toLowerCase() === "x" ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : entity;
  });
}

interface TurnFields {
  reason?: string;
  answer?: string;
  summary?: string;
}

export interface TurnEndMarkup {
  prose: string;
  answer: string;
  reason?: string | undefined;
  incomplete?: boolean;
}

function readAttributeList(source: string, start: number) {
  const fields: TurnFields = {};
  let cursor = start;
  while (cursor < source.length) {
    ATTRIBUTE.lastIndex = cursor;
    const match = ATTRIBUTE.exec(source);
    if (!match) break;
    const name = match[1]!.toLowerCase() as keyof TurnFields;
    if (fields[name] !== undefined) return;
    fields[name] = decodeAttribute(match[2] ?? match[3] ?? "");
    cursor = ATTRIBUTE.lastIndex;
  }
  return { fields, cursor };
}

function readFields(source: string, start: number) {
  const parsed = readAttributeList(source, start);
  if (!parsed) return;
  const close = /^\s*(\/?)>/.exec(source.slice(parsed.cursor));
  if (close) return { fields: parsed.fields, selfClosing: Boolean(close[1]), cursor: parsed.cursor + close[0].length };
}

function readBodyAttributes(body: string): TurnFields | undefined {
  if (!/^(?:answer|reason|summary)\s*=\s*["']/i.test(body)) return;
  const source = ` ${body}`;
  const parsed = readAttributeList(source, 0);
  if (!parsed || !Object.keys(parsed.fields).length || source.slice(parsed.cursor).trim()) return;
  return parsed.fields;
}

const TURN_FIELD_KEYS = new Set(["answer", "summary", "reason"]);

function assignTurnField(fields: TurnFields, key: string, value: unknown): void {
  if (!TURN_FIELD_KEYS.has(key)) return;
  if (typeof value === "string") fields[key as keyof TurnFields] = value;
  else if (key === "reason" && typeof value === "number") fields.reason = String(value);
}

function jsonFields(raw: string): TurnFields | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object") return;
    const fields: TurnFields = {};
    for (const [key, field] of Object.entries(value)) assignTurnField(fields, key, field);
    if (Object.keys(fields).length) return fields;
  } catch {}
}

function bodyFields(body: string): TurnFields | undefined {
  const fenced = /^```(?:json)?\s*(\{[\s\S]*\})\s*```$/i.exec(body);
  if (fenced) return jsonFields(fenced[1]!) ?? { answer: body };
  if (body.startsWith("{")) return jsonFields(body);
  const attrs = readBodyAttributes(body);
  if (attrs) return attrs;
  if (!/^<(?:reason|summary|answer)>/i.test(body)) return body ? { answer: body } : {};
  const fields: TurnFields = {};
  const tags = /<(reason|answer|summary)>([\s\S]*?)<\/\1>/gi;
  for (const match of body.matchAll(tags)) {
    fields[match[1]!.toLowerCase() as keyof TurnFields] = decodeAttribute(match[2]!.trim());
  }
  if (!body.replace(tags, "").trim()) return fields;
}

function readTag(text: string, cursor: number) {
  const header = readFields(text, cursor);
  if (!header) return;
  if (header.selfClosing) return header;
  CLOSE.lastIndex = header.cursor;
  for (let close; (close = CLOSE.exec(text));) {
    if (insideToolData(text, close.index)) continue;
    const body = bodyFields(text.slice(header.cursor, close.index).trim());
    if (body) return { fields: { ...header.fields, ...body }, cursor: CLOSE.lastIndex };
    return;
  }
}

function readInvocation(text: string, cursor: number) {
  const args = text.slice(cursor).trimStart();
  const parenthesis = args.startsWith("(");
  const source = parenthesis ? args.slice(1).trimStart() : args;
  if (!source.startsWith("{")) return;
  const raw = extractBalancedJson(source);
  if (!raw) return;
  const tail = source.slice(raw.length).trimStart();
  if (parenthesis && !tail.startsWith(")")) return;
  const fields = jsonFields(raw);
  if (fields) return { fields, cursor: text.length - tail.length + Number(parenthesis) };
}

function literalMention(text: string, start: number, cursor: number): boolean {
  if (insideToolData(text, start)) return true;
  if (start > 0 && /["'`]/.test(text[start - 1]!)) return true;
  if (text[cursor] !== ">" || /<\/turn[._]end/i.test(text.slice(cursor))) return false;
  const inline = text.slice(text.lastIndexOf("\n", start) + 1, start).trim();
  return Boolean(inline) && /^>[ \t]+\w/.test(text.slice(cursor));
}

function stripClosers(text: string) {
  return text.replace(CLOSE, (tag, index: number) => insideToolData(text, index) ? tag : "");
}

function visibleTurnText(sections: string[], answers: Set<string>, reason?: string): TurnEndMarkup {
  const prose = stripClosers(sections.filter(Boolean).join("\n")).trim();
  return { prose, answer: [...answers].join("\n"), reason };
}

function consumeTurnEnd(text: string, match: RegExpExecArray, offset: number) {
  const cursor = match.index + match[0].length;
  if (match.index < offset || literalMention(text, match.index, cursor)) return;
  const tag = match[0].includes("<") ? readTag(text, cursor) : readInvocation(text, cursor);
  return { start: match.index, tag };
}

function addTurnAnswer(answers: Set<string>, fields: TurnFields): void {
  const answer = (fields.answer || fields.summary)?.trim();
  if (answer) answers.add(answer);
}

export function readTurnEndMarkup(text: string): TurnEndMarkup | undefined {
  if (!/turn[._]end/i.test(text)) return;
  const sections: string[] = [];
  const answers = new Set<string>();
  let reason: string | undefined;
  let offset = 0;
  for (const match of text.matchAll(OPEN)) {
    const entry = consumeTurnEnd(text, match, offset);
    if (!entry) continue;
    sections.push(text.slice(offset, entry.start).trimEnd());
    if (!entry.tag) return { prose: stripClosers(sections.join("\n")).trimEnd(), answer: "", incomplete: true };
    offset = entry.tag.cursor;
    reason ??= entry.tag.fields.reason;
    addTurnAnswer(answers, entry.tag.fields);
  }
  if (!offset && stripClosers(text) === text) return;
  sections.push(text.slice(offset).trim());
  return visibleTurnText(sections, answers, reason);
}

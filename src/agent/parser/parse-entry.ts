import type { ToolCall } from "../../types.js";
import { toolInputText } from "./assistant-markup.js";
import { DEEPSEEK_TOOL_CALL_RE, KIMI_TOOL_CALL_RE, parseAllBracketedToolCalls, parseAllDsmlToolCalls, parseAllIdTaggedToolCalls, parseAllOpenSepToolCalls, parseAllToCodeToolCalls, parseBracketedToolCall, parseDeepseekToolCall, parseDsmlToolCall, parseIdTaggedToolCall, parseKimiToolCall, parseOpenSepToolCall, parseToCodeToolCall, tryJson } from "./vendor-protocols.js";
import { extractBalancedJson, parseXmlToolCall, tryParseCall } from "./xml-protocol.js";

export interface ParseToolCallOptions {
  strict?: boolean | undefined;
}

export function parseToolCall(
  text: string,
  options: ParseToolCallOptions = {},
): ToolCall | undefined {
  text = toolInputText(text);
  if (!text) return undefined;
  const fenced = text.match(/```tool\s*\n?([\s\S]*?)```/i);
  if (fenced?.[1]) {
    const call = tryParseCall(fenced[1]);
    if (call) return call;
  }

  const xmlCall = parseXmlToolCall(text);
  if (xmlCall) return xmlCall;

  const idTagged = parseIdTaggedToolCall(text);
  if (idTagged) return idTagged;

  const dsml = parseDsmlToolCall(text);
  if (dsml) return dsml;

  const openSep = parseOpenSepToolCall(text);
  if (openSep) return openSep;

  const kimi = parseKimiToolCall(text);
  if (kimi) return kimi;

  const deepseek = parseDeepseekToolCall(text);
  if (deepseek) return deepseek;

  const bracketed = parseBracketedToolCall(text);
  if (bracketed) return bracketed;

  const toCode = parseToCodeToolCall(text);
  if (toCode) return toCode;

  if (options.strict) return undefined;

  const heading = text.match(/#{1,3}\s*tool\s*\n\s*(\{[\s\S]*\})/i);
  if (heading?.[1]) {
    const call = tryParseCall(heading[1]);
    if (call) return call;
  }

  const bold = text.match(/\*\*tool\*\*\s*\n\s*(\{[\s\S]*\})/i);
  if (bold?.[1]) {
    const call = tryParseCall(bold[1]);
    if (call) return call;
  }

  const anyFenced = text.match(/```\w*\s*\n?([\s\S]*?)```/);
  if (anyFenced?.[1]) {
    const call = tryParseCall(anyFenced[1]);
    if (call) return call;
  }

  const trailingJson = text.match(
    /(\{"name"\s*:\s*"[^"]+"\s*,\s*"args"\s*:\s*\{[\s\S]*?\}\s*\})\s*$/,
  );
  if (trailingJson?.[1]) {
    const call = tryParseCall(trailingJson[1]);
    if (call) return call;
  }

  return undefined;
}

export function looksLikeTruncatedToolCall(text: string): boolean {
  const openFence = /```tool\s*\n?/i.test(text);
  const closeFence = /```tool[\s\S]*?```/i.test(text);
  if (openFence && !closeFence) return true;
  const jsonStart = text.search(
    /\{\s*"name"\s*:\s*"[A-Za-z][\w.]*"\s*,\s*"args"/,
  );
  if (jsonStart >= 0) {
    const slice = text.slice(jsonStart);
    let depth = 0;
    let inString = false;
    let escaped = false;
    let balanced = false;
    for (const ch of slice) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') inString = !inString;
      if (inString) continue;
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          balanced = true;
          break;
        }
      }
    }
    if (!balanced) return true;
  }
  const idOpeners = [...text.matchAll(/<tool_call:[A-Za-z0-9_-]+>/gi)];
  const lastOpener = idOpeners[idOpeners.length - 1];
  if (lastOpener?.index !== undefined) {
    const after = text.slice(lastOpener.index + lastOpener[0].length);
    if (!/<\/tool_call\b/i.test(after)) return true;
  }
  const bracketOpeners = [...text.matchAll(/\[(?:tool[ _]?call|toolcall|tool)\s*[:=]/gi)];
  const lastBracketOpener = bracketOpeners[bracketOpeners.length - 1];
  if (lastBracketOpener?.index !== undefined) {
    const after = text.slice(lastBracketOpener.index + lastBracketOpener[0].length);
    if (!extractBalancedJson(after)) return true;
  }
  const toCodeOpeners = [
    ...text.matchAll(/(?:^|\s)to\s*=\s*["']?(?:functions\.)?[A-Za-z][\w.]*?["']?\s+code\s*:/gi),
  ];
  const lastToCodeOpener = toCodeOpeners[toCodeOpeners.length - 1];
  if (lastToCodeOpener?.index !== undefined) {
    const after = text.slice(lastToCodeOpener.index + lastToCodeOpener[0].length);
    if (!extractBalancedJson(after)) return true;
  }
  return false;
}

type CallCandidate = { index: number; call: ToolCall | undefined };

function findCallCandidates(text: string): CallCandidate[] {
  const found: CallCandidate[] = [];
  for (const match of text.matchAll(/```tool\s*\n?([\s\S]*?)```/gi)) {
    found.push({ index: match.index, call: tryParseCall(match[1] ?? "") });
  }
  for (const match of text.matchAll(/<tool_call>([\s\S]*?)<\/tool_call>/gi)) {
    found.push({ index: match.index, call: parseXmlToolCall(match[0]) });
  }
  for (const parse of [parseAllIdTaggedToolCalls, parseAllDsmlToolCalls, parseAllOpenSepToolCalls, parseAllBracketedToolCalls, parseAllToCodeToolCalls]) {
    for (const entry of parse(text)) found.push(entry);
  }
  for (const pattern of [KIMI_TOOL_CALL_RE, DEEPSEEK_TOOL_CALL_RE]) {
    for (const match of text.matchAll(new RegExp(pattern.source, "gi"))) {
      const args = tryJson(match[2] ?? "{}") ?? {};
      const call = tryParseCall(JSON.stringify({ name: match[1], args }));
      found.push({ index: match.index, call });
    }
  }
  addFunctionCalls(found, text);
  return found.sort((a, b) => a.index - b.index);
}

function addFunctionCalls(found: CallCandidate[], text: string): void {
  for (const match of text.matchAll(/<function=[\w.]+?>[\s\S]*?<\/function>/gi)) {
    const { index } = match;
    const alreadyCaptured = found.some(entry => index >= entry.index && index < entry.index + 12);
    const overlapsToolCall = /<tool_call>/i.test(text.slice(Math.max(0, index - 24), index));
    if (alreadyCaptured || overlapsToolCall) continue;
    found.push({ index, call: parseXmlToolCall(match[0]) });
  }
}

export function parseToolCallSlots(text: string): (ToolCall | undefined)[] {
  const source = toolInputText(text);
  if (!source) return [];
  const maxPerTool = 5;
  const accepted = new Map<string, { index: number; call: ToolCall }[]>();
  return findCallCandidates(source).map(({ index, call }) => {
    if (!call) return undefined;
    const prior = accepted.get(call.name) ?? [];
    if (prior.length >= maxPerTool) return undefined;
    const mutating = isMutatingToolName(call.name);
    const duplicate = prior.some(entry =>
      (mutating || index - entry.index < 64) && sameToolCall(entry.call, call),
    );
    if (duplicate) return undefined;
    prior.push({ index, call });
    accepted.set(call.name, prior);
    return call;
  });
}

export function parseAllToolCalls(text: string): ToolCall[] {
  return parseToolCallSlots(text).filter(call => call !== undefined);
}

const MUTATING_TOOL_NAMES = new Set([
  "fs.write",
  "fs.writeMany",
  "fs.append",
  "fs.edit",
  "fs.replaceLines",
  "fs.delete",
  "shell.exec",
  "shell.stop",
  "http.fetch",
]);

export function isMutatingToolName(name: string): boolean {
  return MUTATING_TOOL_NAMES.has(name.trim());
}

export function sameToolCall(a: ToolCall, b: ToolCall): boolean {  if (a.name !== b.name) return false;
  try {
    return JSON.stringify(a.args) === JSON.stringify(b.args);
  } catch {
    return false;
  }
}

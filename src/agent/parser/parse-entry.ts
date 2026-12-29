import type { ChatMessage, ToolCall } from "../../types.js";
import { resolveTurnEndReason } from "../turn-end-reasons.js";
import { readToolInput } from "./assistant-markup.js";
import type { NamedToolSpan } from "./named-tools.js";
import {
  DEEPSEEK_TOOL_CALL_RE, KIMI_TOOL_CALL_RE, parseAllDsmlToolCalls, parseAllIdTaggedToolCalls,
  parseAllOpenSepToolCalls, parseAllToCodeToolCalls, parseDeepseekToolCall, parseDsmlToolCall,
  parseIdTaggedToolCall, parseKimiToolCall, parseOpenSepToolCall, parseToCodeToolCall,
  resolveTextToolName, tryJson,
} from "./vendor-protocols.js";
import { extractBalancedJson, parseXmlToolCall, tryParseCall } from "./xml-protocol.js";

export interface ParseToolCallOptions {
  strict?: boolean | undefined;
  fromThinking?: boolean;
}

function namedCall(span: NamedToolSpan): ToolCall | undefined {
  if (!span.raw) return;
  const args = tryJson(span.raw);
  if (!args) return;
  const name = resolveTextToolName(span.name);
  if (typeof args.name !== "string" || !args.args) return { name, args };
  if (resolveTextToolName(args.name) !== name) return;
  const call = tryParseCall(span.raw);
  if (call) return { name, args: call.args };
}

function idProblem(spans: readonly NamedToolSpan[], history: readonly ChatMessage[]) {
  const ids = spans.flatMap(span => span.id ? [span.id] : []);
  if (!ids.length) return;
  const seen = new Set(ids);
  if (ids.length !== seen.size) return "duplicate call IDs";
  if (history.some(message => message.toolCalls?.some(call => seen.has(call.id)))) return "previously issued call IDs";
}

export function namedToolProblem(text: string, history: readonly ChatMessage[]): string | undefined {
  if (!/\[tool|<\w+[._]|<tool_call\s|turn[._]end/i.test(text)) return;
  return prepareCalls(text, false, history).malformed;
}

function prepareCalls(text: string, fromThinking = false, history: readonly ChatMessage[] = []) {
  const { source, spans, end } = readToolInput(text);
  const candidates: CallCandidate[] = [];
  if (fromThinking) return { source, candidates };
  const invalid = "incomplete or invalid tool markup";
  const problem = end?.incomplete ? invalid : idProblem(spans, history);
  if (problem) return { source: "", candidates, malformed: problem };
  for (const span of spans) {
    const call = namedCall(span);
    if (!call) return { source: "", candidates: [], malformed: span.simulated ? "simulated tool results" : invalid };
    candidates.push({ index: span.index, id: span.id, call });
  }
  if (end?.reason && resolveTurnEndReason(end.reason)) {
    const args = { reason: end.reason, ...(end.answer ? { summary: end.answer } : {}) };
    candidates.push({ index: text.length, call: { name: "turn.end", args } });
  }
  return { source, candidates };
}

const TEXT_PROTOCOLS = [
  parseXmlToolCall, parseIdTaggedToolCall, parseDsmlToolCall, parseOpenSepToolCall,
  parseKimiToolCall, parseDeepseekToolCall, parseToCodeToolCall,
];

const LOOSE_JSON = [
  /#{1,3}\s*tool\s*\n\s*(\{[\s\S]*\})/i,
  /\*\*tool\*\*\s*\n\s*(\{[\s\S]*\})/i,
  /```\w*\s*\n?([\s\S]*?)```/,
  /(\{"name"\s*:\s*"[^"]+"\s*,\s*"args"\s*:\s*\{[\s\S]*?\}\s*\})\s*$/,
];

function parseLooseCall(text: string): ToolCall | undefined {
  for (const pattern of LOOSE_JSON) {
    const raw = pattern.exec(text)?.[1];
    if (!raw) continue;
    const call = tryParseCall(raw);
    if (call) return call;
  }
}

export function parseToolCall(text: string, options: ParseToolCallOptions = {}): ToolCall | undefined {
  const { source, candidates } = prepareCalls(text, options.fromThinking);
  if (candidates.length) return findCallCandidates(source, candidates).find(entry => entry.call)?.call;
  if (!source) return;
  const fence = source.match(/```tool\s*\n?([\s\S]*?)```/i)?.[1];
  const fenced = fence && tryParseCall(fence);
  if (fenced) return fenced;
  for (const parse of TEXT_PROTOCOLS) {
    const call = parse(source);
    if (call) return call;
  }
  if (!options.strict) return parseLooseCall(source);
}

function lastOpenerTail(text: string, pattern: RegExp): string | undefined {
  const last = [...text.matchAll(pattern)].at(-1);
  if (last) return text.slice(last.index + last[0].length);
}

export function looksLikeTruncatedToolCall(text: string): boolean {
  if (prepareCalls(text).malformed) return true;
  if (/```tool/i.test(text) && !/```tool[\s\S]*?```/i.test(text)) return true;
  const start = text.search(/\{\s*"name"\s*:\s*"[A-Za-z][\w.]*"\s*,\s*"args"/);
  if (start >= 0 && !extractBalancedJson(text.slice(start))) return true;
  const idTail = lastOpenerTail(text, /<tool_call:[A-Za-z0-9_-]+>/gi);
  if (idTail !== undefined && !/<\/tool_call\b/i.test(idTail)) return true;
  const codeTail = lastOpenerTail(text, /(?:^|\s)to\s*=\s*["']?(?:functions\.)?[A-Za-z][\w.]*?["']?\s+code\s*:/gi);
  return codeTail !== undefined && !extractBalancedJson(codeTail);
}

type CallCandidate = { index: number; call: ToolCall | undefined; id?: string | undefined };

function findCallCandidates(text: string, found: CallCandidate[]): CallCandidate[] {
  for (const match of text.matchAll(/```tool\s*\n?([\s\S]*?)```/gi)) {
    found.push({ index: match.index, call: tryParseCall(match[1] ?? "") });
  }
  for (const match of text.matchAll(/<tool_call>([\s\S]*?)<\/tool_call>/gi)) {
    found.push({ index: match.index, call: parseXmlToolCall(match[0]) });
  }
  for (const parse of [parseAllIdTaggedToolCalls, parseAllDsmlToolCalls, parseAllOpenSepToolCalls, parseAllToCodeToolCalls]) {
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

export function parseToolCallSlots(text: string, fromThinking = false) {
  const { source, candidates } = prepareCalls(text, fromThinking);
  const maxPerTool = 5;
  const accepted = new Map<string, { index: number; call: ToolCall }[]>();
  const found = findCallCandidates(source, candidates);
  const slots = found.map(({ index, call }) => {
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
  return { slots, ids: found.map(entry => entry.id) };
}

export function parseAllToolCalls(text: string): ToolCall[] {
  return parseToolCallSlots(text).slots.filter(call => call !== undefined);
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

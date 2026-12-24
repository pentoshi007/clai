import type { ChatMessage, NativeToolCall } from "../../types.js";
import { redactSecrets } from "../../llm/provider.js";
import { stripThinking } from "../../ui/thinking.js";
import { isCompactionMemoryMessage } from "../compaction/memory-sections.js";
import { isDurableInjectedBlock } from "../durable-blocks.js";
import { MCP_CONTEXT_PREFIX, MCP_SCHEMAS_PREFIX } from "../injected-blocks.js";
import { estimateMessageTokens, estimateMessagesTokens } from "../request-accounting.js";
import { isResponderResultLedgerMessage } from "../responder-context.js";
import { completedToolGroups, removeCanonicalTextToolFences } from "../tool-history-projection.js";

const LEGACY_TURN_BOUNDARY_PREFIX = "TURN BOUNDARY: ";

export const POST_COMPACT_SOFT_UPPER_BAND_TOKENS = 20_000;
const EXCERPT_CHAR_BUDGET = 36_000;
const SETTLED_CALL_TOKEN_LIMIT = 8_192;

type ToolGroup = ReturnType<typeof completedToolGroups>[number];

export function staleCompactionBlock(message: ChatMessage): boolean {
  if (message.role !== "system") return false;
  return isDurableInjectedBlock(message) || isResponderResultLedgerMessage(message) ||
    message.content.startsWith(MCP_CONTEXT_PREFIX) || message.content.startsWith(MCP_SCHEMAS_PREFIX) ||
    message.content.startsWith(LEGACY_TURN_BOUNDARY_PREFIX);
}

export function compactionHistoryStart(messages: readonly ChatMessage[]): number {
  const first = messages[0];
  if (first?.role !== "system" || isCompactionMemoryMessage(first) || staleCompactionBlock(first)) return 0;
  return 1;
}

export function compactExcerpt(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 0) return "";
  const marker = max >= 512 ? "\n…(trimmed oversized dump in compact tail; full may be on disk)…\n" : " … ";
  const half = Math.floor((max - marker.length) / 2);
  if (half < 1) return text.slice(0, max);
  return `${text.slice(0, half)}${marker}${text.slice(-half)}`;
}

function callEvidence(call: NativeToolCall, result: ChatMessage, chars: number): string {
  const status = result.ok === false ? "failed" : "completed";
  const args = compactExcerpt(redactSecrets(JSON.stringify(call.args)), Math.floor(chars / 3));
  const output = compactExcerpt(redactSecrets(result.content), chars - args.length);
  return `${call.name} ${args} (${status}): ${output}`;
}

function settledEvidence(group: ToolGroup, chars: number): ChatMessage {
  const perCall = Math.max(120, Math.floor(chars / group.calls.length));
  const lines = group.calls.map(call => callEvidence(call, group.resultById.get(call.id)!, perCall));
  const content = group.fences ? removeCanonicalTextToolFences(group.message.content, group.fences) : group.message.content;
  const visible = stripThinking(content).visible;
  return {
    role: "assistant",
    content: [compactExcerpt(visible, Math.floor(chars / 4)), "Earlier tool results (excerpts):", ...lines].filter(Boolean).join("\n"),
  };
}

function largeReplay(group: ToolGroup, maxChars: number): boolean {
  const { message } = group;
  if (group.fences && message.content.length > maxChars) return true;
  if (estimateMessageTokens(message) > SETTLED_CALL_TOKEN_LIMIT) return true;
  return Boolean(message.responsesReplay && JSON.stringify(message.responsesReplay.items).length > SETTLED_CALL_TOKEN_LIMIT * 3.3);
}

function leanMessage(message: ChatMessage, chars: number): ChatMessage {
  if (message.role === "system") return message;
  if (message.role !== "assistant") return { ...message, content: compactExcerpt(message.content, chars) };
  const content = compactExcerpt(stripThinking(message.content).visible, chars);
  if (message.toolCalls?.length && content === message.content) return message;
  const { responsesReplay, reasoningBlock, reasoningArtifacts, ...rest } = message;
  if (!message.toolCalls?.length) return { ...rest, content };
  return { ...rest, content, reasoningBlock, reasoningArtifacts };
}

export function trimContinuation(
  messages: readonly ChatMessage[], protectedMessages: ReadonlySet<ChatMessage>, middle: ReadonlySet<ChatMessage>,
  limits: { tool: number; assistant: number; user: number },
): ChatMessage[] {
  const groups = new Map(completedToolGroups(messages).map(group => [group.start, group]));
  const dense = estimateMessagesTokens([...middle]) > POST_COMPACT_SOFT_UPPER_BAND_TOKENS / 2;
  const perMessage = Math.max(90, Math.floor(EXCERPT_CHAR_BUDGET / Math.max(1, middle.size)));
  const tailResults = messages.filter(item => item.role === "tool" && !middle.has(item) && !protectedMessages.has(item));
  const perResult = Math.max(180, Math.floor(EXCERPT_CHAR_BUDGET / Math.max(1, tailResults.length)));
  const tailLimits = { ...limits, tool: Math.min(limits.tool, perResult) };
  const result: ChatMessage[] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (protectedMessages.has(message) || message.role === "system") {
      result.push(message);
      continue;
    }
    const historical = dense && middle.has(message);
    const group = groups.get(index);
    if (group && (historical || largeReplay(group, limits.assistant))) {
      result.push(settledEvidence(group, historical ? perMessage * (group.end - group.start) : limits.tool));
      index = group.end - 1;
      continue;
    }
    const max = tailLimits[message.role];
    result.push(leanMessage(message, historical ? Math.min(max, perMessage) : max));
  }
  return result;
}

export function retainedContinuation(
  messages: readonly ChatMessage[], start: number, protectedMessages: ReadonlySet<ChatMessage>,
): ChatMessage[] {
  return messages.filter((message, index) => {
    if (protectedMessages.has(message)) return true;
    return index >= start && !isCompactionMemoryMessage(message) && !staleCompactionBlock(message);
  });
}

import { createHash, type Hash } from "node:crypto";
import type { ChatMessage, CompletionRequest, CompletionResult } from "../types.js";
import { currentSessionAffinity } from "./session-affinity.js";

const MAX_CONTINUATIONS = 128;
const continuations = new Map<string, string>();

export interface SubqContinuation {
  readonly key: string;
  readonly responseId: string;
  readonly toolResults: readonly ChatMessage[];
  readonly messages: readonly ChatMessage[];
}

export function subqContinuationScope(baseUrl: string, apiKey: string, model: string, purpose: CompletionRequest["purpose"]): string | undefined {
  const session = currentSessionAffinity();
  if (!session || (purpose !== undefined && purpose !== "turn")) return undefined;
  return createHash("sha256").update(JSON.stringify([baseUrl, apiKey, model, session])).digest("hex");
}

function hashMessage(hash: Hash, message: ChatMessage): void {
  const content = message.role === "assistant" ? message.content.trim() : message.content;
  const calls = message.toolCalls?.map(({ id, name, args }) => [id, name, args]);
  hash.update(JSON.stringify([message.role, content, calls, message.toolCallId, message.name])).update("\0");
  for (const image of message.images ?? []) {
    hash.update(JSON.stringify([image.mediaType, image.path])).update("\0");
    hash.update(image.dataBase64).update("\0");
  }
}

function historyHash(scope: string, messages: readonly ChatMessage[]): Hash {
  const hash = createHash("sha256").update(scope).update("\0");
  for (const message of messages) hashMessage(hash, message);
  return hash;
}

function canContinueWith(delta: readonly ChatMessage[], assistant: ChatMessage, resultCount: number): boolean {
  const callIds = new Set(assistant.toolCalls?.map(({ id }) => id));
  const results = delta.slice(0, resultCount);
  const newMessages = delta.slice(resultCount);
  return callIds.size === resultCount &&
    new Set(results.map(({ toolCallId }) => toolCallId)).size === resultCount &&
    results.every(({ toolCallId }) => Boolean(toolCallId && callIds.has(toolCallId))) &&
    newMessages.every(({ role }) => role === "user");
}

export function findSubqContinuation(scope: string | undefined, messages: readonly ChatMessage[]): SubqContinuation | undefined {
  if (!scope) return undefined;
  let index = messages.length - 1;
  while (index >= 0 && messages[index]?.role !== "assistant") index -= 1;
  const assistant = messages[index];
  if (!assistant) return undefined;
  const delta = messages.slice(index + 1);
  const conversation = delta.filter(({ role }) => role !== "system");
  if (conversation.length === 0) return undefined;
  const firstNonTool = conversation.findIndex(({ role }) => role !== "tool");
  const toolResultCount = firstNonTool < 0 ? conversation.length : firstNonTool;
  if (!canContinueWith(conversation, assistant, toolResultCount)) return undefined;
  const key = historyHash(scope, messages.slice(0, index + 1)).digest("hex");
  const responseId = continuations.get(key);
  if (!responseId) return undefined;
  return {
    key,
    responseId,
    toolResults: conversation.slice(0, toolResultCount),
    messages: delta.filter(({ role }) => role !== "tool"),
  };
}

export function rememberSubqContinuation(scope: string | undefined, messages: readonly ChatMessage[], result: CompletionResult): void {
  if (!scope || !result.responseId || !/^(?:stop|tool_calls)$/.test(result.finishReason ?? "")) return;
  const hash = historyHash(scope, messages);
  hashMessage(hash, { role: "assistant", content: result.text, toolCalls: result.toolCalls });
  const key = hash.digest("hex");
  continuations.delete(key);
  continuations.set(key, result.responseId);
  if (continuations.size > MAX_CONTINUATIONS) continuations.delete(continuations.keys().next().value!);
}

export function forgetSubqContinuation(continuation: SubqContinuation): void {
  if (continuations.get(continuation.key) === continuation.responseId) continuations.delete(continuation.key);
}

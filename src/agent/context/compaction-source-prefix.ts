import type { ChatMessage } from "../../types.js";
import { estimateMessageTokens, estimateMessagesTokens, estimateTextTokens } from "../request-accounting.js";
import { redactSecrets } from "../../llm/provider.js";
import { stripThinking } from "../../ui/thinking.js";
import { staleCompactionBlock } from "./compaction-continuation.js";
import { expandKeepStartForToolPairs } from "../tool-history.js";

export function compactionSourcePrefixEnd(input: {
  readonly messages: readonly ChatMessage[];
  readonly start: number;
  readonly tailStart: number;
  readonly prompt: string;
  readonly budgetTokens: number;
}): number | undefined {
  if (input.budgetTokens <= 0) return undefined;
  let low = input.start + 1;
  let high = input.tailStart;
  let end = input.start;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const tokens = estimateMessagesTokens([
      ...input.messages.slice(0, middle),
      { role: "user", content: input.prompt },
    ]);
    if (tokens <= input.budgetTokens) {
      end = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  end = expandKeepStartForToolPairs([...input.messages], end);
  return end > input.start ? end : undefined;
}

function visibleRecord(message: ChatMessage): string {
  if (staleCompactionBlock(message)) return "";
  const { role, toolCallId, ok } = message;
  const content = role === "assistant" ? stripThinking(message.content).visible : message.content;
  const toolCalls = message.toolCalls?.map(({ id, name, args }) => ({ id, name, args }));
  return redactSecrets(JSON.stringify({ role, content, toolCalls, toolCallId, ok }));
}

export function fitVisibleContinuation(
  messages: readonly ChatMessage[], prefixEnd: number, budget: number, promptFor: (text: string) => string,
): { sourceMessages: ChatMessage[]; prompt: string } | undefined {
  const fixed = estimateMessageTokens({ role: "user", content: promptFor("") });
  let prefixTokens = estimateMessagesTokens(messages.slice(0, prefixEnd));
  let suffixTokens = 0;
  const records: string[] = [];
  for (let index = messages.length - 1; index >= 1; index--) {
    const message = messages[index]!;
    if (message.images?.length) return undefined;
    const record = visibleRecord(message);
    if (record) {
      suffixTokens += estimateTextTokens(record + "\n");
      records.push(record);
    }
    if (suffixTokens + fixed > budget) return undefined;
    if (index > prefixEnd) continue;
    if (index < prefixEnd) prefixTokens -= estimateMessageTokens(message);
    if (message.role === "tool" || prefixTokens + suffixTokens + fixed > budget) continue;
    return { sourceMessages: messages.slice(0, index), prompt: promptFor(records.reverse().join("\n")) };
  }
  return undefined;
}

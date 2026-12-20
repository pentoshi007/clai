import type { ChatMessage, SuccessfulRequestSnapshot } from "../types.js";
import { accountAssembledRequest, type RequestAccounting } from "./request-accounting.js";
import { COMPACTION_INPUT_SAFETY_TOKENS, compactionOutputCeiling } from "./compaction-summary.js";
import { isCompactionMemoryMessage } from "./compaction/memory-sections.js";
import { isDurableInjectedBlock } from "./durable-blocks.js";
import { buildCompactionReplayMessages, comparableMessage } from "./compaction/summary-execution.js";
import { projectToolHistory } from "./tool-history.js";
export { CompactionOverLimitError, executeCompactionSummary, isCompactionOverLimitError } from "./compaction/summary-execution.js";
export { buildCompactionReplayMessages };
export type { CompactionSummaryExecution } from "./compaction/summary-execution.js";

export interface CompactionReplayPlan {
  readonly messages: ChatMessage[];
  readonly accounting: RequestAccounting;
  readonly continuationAccounting: RequestAccounting;
}

interface ReplayInput {
  readonly baseRequest: SuccessfulRequestSnapshot;
  readonly history: readonly ChatMessage[];
  readonly prompt: string;
  readonly maxTokens: number;
  readonly contextLimitTokens?: number | undefined;
  readonly stream?: boolean | undefined;
}

function canReplay(messages: readonly ChatMessage[]): boolean {
  return !messages.some(message => message.content.includes("[context-note]")) && !projectToolHistory(messages).changed;
}

function alignsWithSnapshot(snapshot: readonly ChatMessage[], head: ChatMessage): boolean {
  const key = comparableMessage(head);
  if (head.role !== "system") return snapshot.some(message => comparableMessage(message) === key);
  if (comparableMessage(snapshot[0]!) === key) return true;
  if (!isCompactionMemoryMessage(head) && !isDurableInjectedBlock(head)) return false;
  return snapshot[0]?.role === "system" && !!snapshot[1] && comparableMessage(snapshot[1]) === key;
}

function replayAccounting(input: ReplayInput, messages: readonly ChatMessage[], forSummary: boolean): RequestAccounting {
  const { baseRequest, contextLimitTokens } = input;
  return accountAssembledRequest({
    provider: baseRequest.provider,
    model: baseRequest.model,
    messages,
    stream: input.stream ?? true,
    tools: baseRequest.tools,
    toolChoice: baseRequest.toolChoice,
    parallelToolCalls: baseRequest.parallelToolCalls,
    reasoning: baseRequest.thinking,
    contextLimitTokens,
    ...(forSummary ? {
      reservedOutputTokens: Math.min(input.maxTokens, compactionOutputCeiling(baseRequest.provider, baseRequest.model)),
      safetyMarginTokens: COMPACTION_INPUT_SAFETY_TOKENS,
    } : {}),
  }).accounting;
}

export function planCompactionReplay(input: ReplayInput): CompactionReplayPlan | undefined {
  const { baseRequest, history, prompt } = input;
  const head = history[0];
  if (!head || !baseRequest.messages.length) return undefined;
  if (!canReplay(baseRequest.messages) || !canReplay(history)) return undefined;
  if (!alignsWithSnapshot(baseRequest.messages, head)) return undefined;
  const messages = buildCompactionReplayMessages(baseRequest, history, prompt);
  return {
    messages,
    accounting: replayAccounting(input, messages, true),
    continuationAccounting: replayAccounting(input, messages.slice(0, -1), false),
  };
}

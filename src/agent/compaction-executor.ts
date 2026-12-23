import type { ChatMessage, SuccessfulRequestSnapshot } from "../types.js";
import { accountAssembledRequest, type RequestAccounting } from "./request-accounting.js";
import { COMPACTION_INPUT_SAFETY_TOKENS, compactionOutputCeiling } from "./compaction-summary.js";
import { isCompactionMemoryMessage } from "./compaction/memory-sections.js";
import { isDurableInjectedBlock } from "./durable-blocks.js";
import { buildCompactionReplayMessages } from "./compaction/summary-execution.js";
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

export function capturedStableSystem(snapshot: SuccessfulRequestSnapshot | undefined): string | undefined {
  const head = snapshot?.messages[0];
  if (head?.role !== "system" || isDurableInjectedBlock(head) || isCompactionMemoryMessage(head)) return undefined;
  return head.content;
}

export function missingStableSystem(history: readonly ChatMessage[], system: string | undefined): ChatMessage[] {
  if (system === undefined || (history[0]?.role === "system" && history[0].content === system)) return [];
  return [{ role: "system", content: system }];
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
  if (!canReplay(history)) return undefined;
  const messages = buildCompactionReplayMessages(baseRequest, history, prompt);
  if (!messages) return undefined;
  return {
    messages,
    accounting: replayAccounting(input, messages, true),
    continuationAccounting: replayAccounting(input, messages.slice(0, -1), false),
  };
}

import type {
  ChatMessage,
  CompletionResult,
  ProviderId,
  SuccessfulRequestSnapshot,
  ToolDefinition,
} from "../../types.js";
import type { OperationLedger } from "../../llm/operation-ledger.js";
import type { CompactionSummaryStage } from "../context-manager.js";
import {
  COMPACTION_MAP_MAX_COMPLETION_TOKENS,
  COMPACTION_MAX_COMPLETION_TOKENS,
  compactionSystemPrompt,
} from "../compaction-summary.js";
import { executeCompactionSummary } from "../compaction-executor.js";

export interface CompactionExecutionState {
  activeId?: string | undefined;
  activeLedger?: OperationLedger | undefined;
  replaySnapshot?: SuccessfulRequestSnapshot | undefined;
}

export interface CompactionSummarizerPorts {
  readonly provider: ProviderId;
  readonly model: string;
  readonly identity?: import("../../identity.js").Identity | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly history: ChatMessage[];
  readonly state: CompactionExecutionState;
  readonly currentContextLimitTokens: () => number | undefined;
  readonly measureRequestTokens?: ((estimatedTokens: number) => number | undefined) | undefined;
  readonly toolsForSourceMessages: () => ToolDefinition[] | undefined;
  readonly requestSettings?: (() => Omit<SuccessfulRequestSnapshot, "messages">) | undefined;
  readonly writeDelta: (id: string, text: string, replace?: boolean) => void;
  readonly onUsage?: ((completion: CompletionResult) => void) | undefined;
  readonly execute?: typeof executeCompactionSummary | undefined;
}

function summarySource(ports: CompactionSummarizerPorts, sourceMessages: readonly ChatMessage[] | undefined) {
  const replay = ports.state.replaySnapshot;
  if (replay) return { baseRequest: replay, history: ports.history };
  const requestSettings = ports.requestSettings?.();
  if (requestSettings) return { sourceMessages, requestSettings };
  return { sourceMessages, tools: sourceMessages ? ports.toolsForSourceMessages() : undefined };
}

const summarize = async (
  ports: CompactionSummarizerPorts,
  summaryPrompt: string,
  stage?: CompactionSummaryStage,
): Promise<string> => {
  const map = stage?.phase === "map";
  const compactionId = map ? undefined : ports.state.activeId;
  const execute = ports.execute ?? executeCompactionSummary;
  const source = summarySource(ports, stage?.sourceMessages);
  const sameShape = Boolean(ports.state.replaySnapshot) || stage?.sourceMessages?.length === ports.history.length;
  return execute({
    provider: ports.provider,
    model: ports.model,
    systemContent: compactionSystemPrompt(ports.identity),
    prompt: summaryPrompt,
    maxTokens: map ? COMPACTION_MAP_MAX_COMPLETION_TOKENS : COMPACTION_MAX_COMPLETION_TOKENS,
    signal: ports.signal,
    ...source,
    contextLimitTokens: ports.currentContextLimitTokens(),
    ...(sameShape ? { measureRequestTokens: ports.measureRequestTokens } : {}),
    operation: ports.state.activeLedger,
    qualityRetry: true,
    retryOnServerError: false,
    retryOnTruncation: false,
    retryOnRequestShapeRejection: false,
    stream: true,
    onToken: compactionId
      ? (text, replace) => ports.writeDelta(compactionId, text, replace)
      : undefined,
    onUsage: ports.onUsage,
  });
};

export const createCompactionSummarizer = (ports: CompactionSummarizerPorts) =>
  (summaryPrompt: string, stage?: CompactionSummaryStage): Promise<string> =>
    summarize(ports, summaryPrompt, stage);

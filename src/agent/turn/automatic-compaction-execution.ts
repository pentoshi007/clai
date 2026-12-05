import type { ChatMessage, ProviderId, ToolDefinition } from "../../types.js";
import { effectiveContextWindowTokens } from "../../llm/context-windows.js";
import { REQUEST_CONTEXT_PREFIX, upsertRequestContextMessage } from "../../llm/system-messages.js";
import {
  compactMessagesWithSummary,
  type CompactResult,
  type CompactionSummaryStage,
} from "../context-manager.js";
import { buildContextBreakdown } from "../context-breakdown.js";
import { calibratedCompactionSinglePassInputBudget } from "../compaction-summary.js";
import { latestKeyedBlock } from "../injected-blocks.js";
import { estimateMessagesTokens } from "../request-accounting.js";

export interface AutomaticCompactionExecutionInput {
  readonly messages: ChatMessage[];
  readonly summarize: (
    prompt: string,
    stage?: CompactionSummaryStage,
  ) => Promise<string>;
  readonly tools: readonly ToolDefinition[] | undefined;
  readonly provider: ProviderId;
  readonly model: string;
  readonly contextLimitTokens: number | undefined;
  readonly keepRecent: number;
  readonly forceDirectSinglePass: boolean;
  readonly forcePrefixSlice?: boolean | undefined;
  readonly durableEnvelope: string | undefined;
}

export const executeAutomaticCompaction = async (
  input: AutomaticCompactionExecutionInput,
): Promise<CompactResult> => {
  const schemaTokens = buildContextBreakdown(
    [],
    input.tools,
  ).estimatedTotalTokens;
  const contextLimit = effectiveContextWindowTokens(
    input.provider,
    input.model,
    input.contextLimitTokens,
  );
  const calibratedInputBudget = calibratedCompactionSinglePassInputBudget(
    contextLimit,
    input.provider,
    input.model,
  );
  const requestContext = latestKeyedBlock(input.messages, REQUEST_CONTEXT_PREFIX);
  const result = await compactMessagesWithSummary(input.messages, input.summarize, {
    budgetTokens: 0,
    keepRecent: input.keepRecent,
    singleAdmission: true,
    preserveActiveTurn: true,
    ...(input.forceDirectSinglePass ? { forceDirectSinglePass: true } : {}),
    ...(input.forcePrefixSlice ? { forcePrefixSlice: true } : {}),
    singlePassInputBudgetTokens: Math.max(
      0,
      calibratedInputBudget - schemaTokens,
    ),
    ...(input.durableEnvelope
      ? { durableEnvelope: input.durableEnvelope }
      : {}),
  });
  if (!result.summarized || !requestContext) return result;
  upsertRequestContextMessage(result.messages, requestContext);
  return { ...result, after: result.messages.length, afterTokens: estimateMessagesTokens(result.messages) };
};

import type { ChatMessage, ProviderId, SuccessfulRequestSnapshot } from "../../types.js";
import { effectiveContextWindowTokens } from "../../llm/context-windows.js";
import { planCompactionReplay } from "../compaction-executor.js";
import {
  buildDirectCompactionPrompt,
  COMPACTION_MAX_COMPLETION_TOKENS,
} from "../compaction-summary.js";

export interface CompactionReplaySelectionInput {
  readonly snapshot: SuccessfulRequestSnapshot | undefined;
  readonly history: readonly ChatMessage[];
  readonly provider: ProviderId;
  readonly model: string;
  readonly contextLimitTokens: number | undefined;
  readonly durableEnvelope: string | undefined;
  readonly orchestration?: boolean | undefined;
}

export const selectCompactionReplaySnapshot = (
  input: CompactionReplaySelectionInput,
): SuccessfulRequestSnapshot | undefined => {
  if (input.snapshot?.provider !== input.provider || input.snapshot.model !== input.model) return undefined;
  const replayPlan = planCompactionReplay({
    baseRequest: input.snapshot,
    history: input.history,
    prompt: buildDirectCompactionPrompt({
      messages: input.history,
      ...(input.durableEnvelope
        ? { durableState: input.durableEnvelope }
        : {}),
      ...(input.orchestration ? { orchestration: true } : {}),
    }),
    maxTokens: COMPACTION_MAX_COMPLETION_TOKENS,
    contextLimitTokens: effectiveContextWindowTokens(
      input.provider,
      input.model,
      input.contextLimitTokens,
    ),
    stream: true,
  });
  return replayPlan && !replayPlan.accounting.overLimit
    ? input.snapshot
    : undefined;
};

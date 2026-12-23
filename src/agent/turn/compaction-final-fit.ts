import type { ChatMessage, ProviderId, ReasoningPreference, ToolDefinition } from "../../types.js";
import { accountAssembledRequest } from "../request-accounting.js";

export interface CompactionFinalFitInput {
  readonly provider: ProviderId;
  readonly model: string;
  readonly messages: readonly ChatMessage[];
  readonly contextLimitTokens: number | undefined;
  readonly selectTools: () => readonly ToolDefinition[] | undefined;
  readonly outputReserve?: ((toolsAttached: boolean) => number) | undefined;
  readonly thinking?: ReasoningPreference | undefined;
}

export const measureCompactionFinalFit = (
  input: CompactionFinalFitInput,
): ReturnType<typeof accountAssembledRequest> => {
  const tools = input.selectTools();
  return accountAssembledRequest({
    provider: input.provider,
    model: input.model,
    messages: input.messages,
    stream: true,
    reasoning: input.thinking,
    reservedOutputTokens: input.outputReserve?.(Boolean(tools?.length)),
    ...(tools?.length ? { tools, toolChoice: "auto", parallelToolCalls: true } : {}),
    ...(input.contextLimitTokens !== undefined
      ? { contextLimitTokens: input.contextLimitTokens }
      : {}),
  });
};

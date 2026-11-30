import { effectiveContextWindowTokens, MIN_CUSTOM_CONTEXT_LIMIT_TOKENS } from "../../llm/context-windows.js";
import { customContextLimit } from "../../store/context-limits.js";
import type { ProviderId } from "../../types.js";

export function isSubagentContextLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= MIN_CUSTOM_CONTEXT_LIMIT_TOKENS;
}

export function subagentContextLimit(provider: ProviderId, model: string, override?: number | undefined): number {
  return effectiveContextWindowTokens(
    provider,
    model,
    isSubagentContextLimit(override) ? override : customContextLimit(provider, model),
  );
}

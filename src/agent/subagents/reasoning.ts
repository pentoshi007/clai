import { highestReasoningPreference, lowestReasoningPreference } from "../../llm/lowest-reasoning.js";
import type { ProviderId, ReasoningPreference } from "../../types.js";
import type { SubagentMode } from "./types.js";

export function subagentReasoning(mode: SubagentMode): (provider: ProviderId, model: string) => ReasoningPreference {
  return mode === "implement" ? highestReasoningPreference : lowestReasoningPreference;
}

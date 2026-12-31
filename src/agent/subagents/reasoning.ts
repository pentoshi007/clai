import { effectiveThinkingEffort } from "../../llm/capabilities.js";
import { highestReasoningPreference, lowestReasoningPreference } from "../../llm/lowest-reasoning.js";
import type { ProviderId, ReasoningPreference } from "../../types.js";
import { HACKER_ROLE_DEFAULTS, type HackerSubagentRole } from "./hacker-types.js";
import type { SubagentMode } from "./types.js";

export function subagentReasoning(mode: SubagentMode): (provider: ProviderId, model: string) => ReasoningPreference {
  return mode === "implement" ? highestReasoningPreference : lowestReasoningPreference;
}

function highReasoningPreference(provider: ProviderId, model: string): ReasoningPreference {
  const effort = effectiveThinkingEffort(provider, model, { enabled: true, effort: "high" });
  if (effort && effort !== "none") return { enabled: true, effort };
  return highestReasoningPreference(provider, model);
}

export function hackerRoleReasoning(role: HackerSubagentRole): (provider: ProviderId, model: string) => ReasoningPreference {
  return HACKER_ROLE_DEFAULTS[role].effort === "max" ? highestReasoningPreference : highReasoningPreference;
}

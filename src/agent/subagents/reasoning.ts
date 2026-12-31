import { highestReasoningPreference } from "../../llm/lowest-reasoning.js";
import type { ProviderId, ReasoningPreference } from "../../types.js";
import type { HackerSubagentRole } from "./hacker-types.js";
import type { SubagentMode } from "./types.js";

export interface MainThinkingContext {
  readonly provider: ProviderId;
  readonly model: string;
  readonly thinking?: ReasoningPreference | undefined;
}

export interface SubagentThinkingInput {
  readonly provider: ProviderId;
  readonly model: string;
  readonly mainProvider?: ProviderId | undefined;
  readonly mainModel?: string | undefined;
  readonly mainThinking?: ReasoningPreference | undefined;
  readonly chosenThinking?: ReasoningPreference | undefined;
}

function matchedMainThinking(thinking: ReasoningPreference): ReasoningPreference {
  return { enabled: thinking.enabled, effort: thinking.effort };
}

export function resolveSubagentThinking(input: SubagentThinkingInput): ReasoningPreference {
  if (input.chosenThinking) return input.chosenThinking;
  const sameRoute = input.mainProvider === input.provider && input.mainModel === input.model;
  if (sameRoute && input.mainThinking) return matchedMainThinking(input.mainThinking);
  return highestReasoningPreference(input.provider, input.model);
}

export function subagentReasoning(_mode: SubagentMode): (provider: ProviderId, model: string) => ReasoningPreference {
  return highestReasoningPreference;
}

export function hackerRoleReasoning(_role: HackerSubagentRole): (provider: ProviderId, model: string) => ReasoningPreference {
  return highestReasoningPreference;
}

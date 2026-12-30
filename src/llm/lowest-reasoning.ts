import type {
  CompletionRequest,
  ProviderId,
  ReasoningPreference,
} from "../types.js";
import { EFFORT_SCALE } from "./reasoning-controls.js";
import {
  displayReasoningEfforts,
  effectiveThinkingEffort,
  isReasoningUnsupported,
  learnedRouteEfforts,
} from "./capabilities.js";
import { resolveBuiltInProfile } from "./provider-profiles.js";
import { mainEffortFloorKnown } from "./main-effort-discovery.js";

function floorVocabulary(
  provider: ProviderId,
  model: string,
  profileEfforts: readonly string[],
): readonly string[] {
  if (!mainEffortFloorKnown(provider, model)) return [];
  const learned = learnedRouteEfforts(provider, model);
  if (learned?.length) return learned;
  const declared = displayReasoningEfforts(provider, model);
  return declared?.length ? declared : profileEfforts;
}

export function lowestReasoningPreference(
  provider: ProviderId,
  model: string,
): ReasoningPreference {
  const { reasoning } = resolveBuiltInProfile({ provider, model });
  const accepted = floorVocabulary(provider, model, reasoning.acceptedEfforts);
  const disableByOmission =
    reasoning.disableForm === undefined ||
    reasoning.disableForm === "omit-control";
  const disableAllowed =
    reasoning.generation !== "mandatory" &&
    reasoning.disable === "supported" &&
    (disableByOmission ||
      accepted.length === 0 ||
      accepted.includes("none"));
  if (reasoning.control.status === "unsupported" || disableAllowed) {
    return { enabled: false, effort: "none" };
  }
  const selectable =
    reasoning.generation === "mandatory"
      ? accepted.filter((effort) => effort !== "none")
      : accepted;
  const least = EFFORT_SCALE.find((effort) => selectable.includes(effort));
  const effort =
    least ?? (reasoning.generation === "mandatory" ? "minimal" : "none");
  return { enabled: effort !== "none", effort };
}

export function withLowestReasoning(
  request: CompletionRequest,
  provider: ProviderId,
  model: string,
): CompletionRequest {
  return { ...request, thinking: lowestReasoningPreference(provider, model) };
}

export function highestReasoningPreference(
  provider: ProviderId,
  model: string,
): ReasoningPreference {
  if (isReasoningUnsupported(provider, model)) return { enabled: false, effort: "none" };
  const effort = effectiveThinkingEffort(provider, model, { enabled: true, effort: "max" });
  return { enabled: true, effort: effort && effort !== "none" ? effort : "max" };
}

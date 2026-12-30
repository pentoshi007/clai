import { AsyncLocalStorage } from "node:async_hooks";
import type { ProviderId, ReasoningEffort } from "../types.js";
import type { ReasoningControlDialect } from "./provider-profile.js";
import { WIRE_EFFORT_SCALE } from "./reasoning-controls.js";
import { currentIsolatedSessionAffinity } from "./session-affinity.js";

interface MainEffortKnowledge {
  accepted: Set<ReasoningEffort>;
  rejected: Set<ReasoningEffort>;
  outcomes: Map<ReasoningEffort, ReasoningEffort>;
}

interface MainEffortProbe {
  provider: ProviderId;
  model: string;
  effort: ReasoningEffort;
}

export const CEILING_LADDER: readonly ReasoningEffort[] = ["max", "xhigh", "high", "medium", "low"];

export const FLOOR_LADDER: readonly ReasoningEffort[] = ["none", "low", "medium", "high", "xhigh", "max"];

const knowledge = new Map<string, MainEffortKnowledge>();
const probes = new AsyncLocalStorage<MainEffortProbe>();
const EFFORT_DIALECTS: ReadonlySet<ReasoningControlDialect> = new Set([
  "openai-effort",
  "openai-nested-reasoning",
  "meta-reasoning-effort",
  "modal-advertised-effort",
  "deepseek-thinking",
]);

function scopedKey(scope: string | undefined, provider: ProviderId, model: string): string {
  return `${scope ?? "shared"}:${provider}:${model.trim().toLowerCase().replace(/^free-\d+\//, "")}`;
}

function routeKey(provider: ProviderId, model: string): string {
  return scopedKey(currentIsolatedSessionAffinity(), provider, model);
}

function knownEfforts(provider: ProviderId, model: string): MainEffortKnowledge | undefined {
  return knowledge.get(routeKey(provider, model)) ?? knowledge.get(scopedKey(undefined, provider, model));
}

function writableEfforts(provider: ProviderId, model: string): MainEffortKnowledge {
  const key = routeKey(provider, model);
  const source = knownEfforts(provider, model);
  const known = knowledge.get(key) ?? {
    accepted: new Set(source?.accepted),
    rejected: new Set(source?.rejected),
    outcomes: new Map(source?.outcomes),
  };
  knowledge.delete(key);
  knowledge.set(key, known);
  while (knowledge.size > 512) knowledge.delete(knowledge.keys().next().value!);
  return known;
}

export function isEffortControlDialect(dialect: ReasoningControlDialect): boolean {
  return EFFORT_DIALECTS.has(dialect);
}

export function withMainEffortProbe<T>(probe: MainEffortProbe, run: () => T): T {
  return probes.run(probe, run);
}

export function mainEffortProbe(provider: string, model: string): ReasoningEffort | undefined {
  const probe = probes.getStore();
  return probe?.provider === provider && probe.model.toLowerCase() === model.toLowerCase()
    ? probe.effort : undefined;
}

export function hasMainEffortKnowledge(provider: ProviderId, model: string): boolean {
  return knownEfforts(provider, model) !== undefined;
}

export function mainEffortVerdict(provider: ProviderId, model: string, effort: ReasoningEffort): boolean | undefined {
  const known = knownEfforts(provider, model);
  if (known?.accepted.has(effort)) return true;
  return known?.rejected.has(effort) ? false : undefined;
}

export function isUntestedRung(provider: ProviderId, model: string, effort: ReasoningEffort): boolean {
  return CEILING_LADDER.includes(effort) &&
    hasMainEffortKnowledge(provider, model) &&
    mainEffortVerdict(provider, model, effort) === undefined;
}

export function rejectedMainEfforts(provider: ProviderId, model: string): readonly ReasoningEffort[] {
  const rejected = knownEfforts(provider, model)?.rejected;
  return WIRE_EFFORT_SCALE.filter((effort) => rejected?.has(effort));
}

export function mainEffortFloorKnown(provider: ProviderId, model: string): boolean {
  const known = knownEfforts(provider, model);
  if (!known) return true;
  const floor = FLOOR_LADDER.find((effort) => !known.rejected.has(effort));
  return floor === undefined || known.accepted.has(floor);
}

function verifiedAtOrBelow(
  known: MainEffortKnowledge,
  requested: ReasoningEffort,
): ReasoningEffort | undefined {
  const rank = WIRE_EFFORT_SCALE.indexOf(requested);
  const nearest = CEILING_LADDER.find((effort) => WIRE_EFFORT_SCALE.indexOf(effort) <= rank && !known.rejected.has(effort));
  return nearest && known.accepted.has(nearest) ? nearest : undefined;
}

export function resolvedMainEffort(
  provider: ProviderId,
  model: string,
  requested: ReasoningEffort,
): ReasoningEffort | undefined {
  const known = knownEfforts(provider, model);
  if (!known) return undefined;
  if (known.accepted.has(requested)) return requested;
  return known.outcomes.get(requested) ?? verifiedAtOrBelow(known, requested);
}

export function rememberMainEffort(
  provider: ProviderId,
  model: string,
  requested: ReasoningEffort,
  accepted: ReasoningEffort,
  advertised: readonly string[] = [],
): readonly ReasoningEffort[] {
  const known = writableEfforts(provider, model);
  for (const effort of WIRE_EFFORT_SCALE) {
    if (effort !== accepted && !advertised.includes(effort)) continue;
    known.accepted.add(effort);
    known.rejected.delete(effort);
  }
  if (requested !== "none" || accepted === "none") known.outcomes.set(requested, accepted);
  return WIRE_EFFORT_SCALE.filter((effort) => known.accepted.has(effort));
}

export function rememberMainRejections(
  provider: ProviderId,
  model: string,
  efforts: readonly ReasoningEffort[],
): void {
  if (efforts.length === 0) return;
  const known = writableEfforts(provider, model);
  for (const effort of efforts) {
    known.accepted.delete(effort);
    known.rejected.add(effort);
  }
  for (const [requested, accepted] of known.outcomes) {
    if (known.rejected.has(accepted)) known.outcomes.delete(requested);
  }
}

export function forgetMainEffort(provider: ProviderId, model: string, rejected: ReasoningEffort): void {
  if (hasMainEffortKnowledge(provider, model)) rememberMainRejections(provider, model, [rejected]);
}

export function restoreMainEfforts(
  provider: ProviderId,
  model: string,
  accepted: readonly string[],
  rejected: readonly string[],
): void {
  knowledge.set(scopedKey(undefined, provider, model), {
    accepted: new Set(WIRE_EFFORT_SCALE.filter((effort) => accepted.includes(effort))),
    rejected: new Set(WIRE_EFFORT_SCALE.filter((effort) => rejected.includes(effort))),
    outcomes: new Map(),
  });
}

export function resetMainEffortKnowledge(): void {
  knowledge.clear();
}

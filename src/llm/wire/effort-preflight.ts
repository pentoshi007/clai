import type {
  ChatMessage,
  CompletionRequestPurpose,
  ProviderId,
  ReasoningEffort,
} from "../../types.js";
import {
  displayReasoningEfforts,
  isReasoningUnsupported,
  learnModelReasoningSupport,
  liveEffortsUnpublished,
  markReasoningUnsupported,
  modelCatalogFacts,
  modelSupportsThinking,
  modelReasoningEfforts,
  registerWireRejectionEfforts,
  routeReasoningIsMandatory,
  scopedRuntimeReasoningEffortsKnown,
} from "../capabilities.js";
import { WIRE_EFFORT_SCALE } from "../reasoning-controls.js";
import { catalogEffortList } from "../catalog-facts.js";
import { usesLiveCatalog } from "../custom-profile-resolver.js";
import { resolveBuiltInProfile } from "../provider-profiles.js";
import {
  CEILING_LADDER,
  FLOOR_LADDER,
  hasMainEffortKnowledge,
  isEffortControlDialect,
  mainEffortFloorKnown,
  mainEffortVerdict,
  rejectedMainEfforts,
  rememberMainEffort,
  rememberMainRejections,
  resetMainEffortKnowledge,
  resolvedMainEffort,
} from "../main-effort-discovery.js";
import { currentIsolatedSessionAffinity, currentSessionAffinity } from "../session-affinity.js";

export const PREFLIGHT_MESSAGES: ChatMessage[] = [
  { role: "user", content: "Reply with exactly: ok" },
];

export const PREFLIGHT_MAX_TOKENS = 16;

export type EffortProbeOutcome = "accepted" | "unsupported" | "abort" |
  { readonly acceptedEfforts: readonly string[] };

export interface EffortPreflightRoute {
  providerId: ProviderId;
  model: string;
  endpoint?: string | undefined;
  requested: ReasoningEffort;
  purpose?: CompletionRequestPurpose | undefined;
  rejectedEffort?: ReasoningEffort | undefined;
}

interface LadderResult {
  readonly accepted: ReasoningEffort | undefined;
  readonly rejected: readonly ReasoningEffort[];
}

const SKIPPED_PURPOSES: ReadonlySet<CompletionRequestPurpose> = new Set([
  "compaction",
  "evaluation",
  "auxiliary",
]);

const MAX_PROBED_KEYS = 400;

const EFFORT_RANK = new Map<string, number>(
  WIRE_EFFORT_SCALE.map((effort, index) => [effort, index]),
);

const probedKeys = new Set<string>();

const pendingProbes = new Map<string, Promise<LadderResult>>();

const probeOutcomes = new Map<string, LadderResult>();

function rankOf(effort: ReasoningEffort): number {
  return EFFORT_RANK.get(effort) ?? -1;
}

function isSubagentProbe(route: EffortPreflightRoute): boolean {
  return route.purpose === undefined;
}

export function omissionKeepsReasoning(provider: ProviderId): boolean {
  return provider === "fireworks" || usesLiveCatalog(provider);
}

export function effortPreflightKey(route: EffortPreflightRoute): string {
  const endpoint = (route.endpoint ?? "").replace(/\/+$/, "");
  return [
    currentSessionAffinity() ?? "shared",
    route.providerId,
    endpoint,
    route.model,
    route.requested,
    route.purpose ?? "subagent",
  ].join("|");
}

function scopedSubagentKnowledge(route: EffortPreflightRoute): boolean | undefined {
  return isSubagentProbe(route)
    ? scopedRuntimeReasoningEffortsKnown(route.providerId, route.model)
    : undefined;
}

export function needsEffortPreflight(route: EffortPreflightRoute): boolean {
  if (route.purpose && SKIPPED_PURPOSES.has(route.purpose)) return false;
  const key = effortPreflightKey(route);
  const scopedKnown = scopedSubagentKnowledge(route);
  if (scopedKnown !== undefined && probeOutcomes.has(key)) {
    return probeOutcomes.get(key)!.accepted !== undefined && !scopedKnown;
  }
  if (!route.rejectedEffort && probedKeys.has(key)) return false;
  if (!probesRoute(route)) return false;
  return isSubagentProbe(route) ? needsFloorProbe(route) : needsCeilingProbe(route);
}

function probesRoute({ providerId, model }: EffortPreflightRoute): boolean {
  if (usesLiveCatalog(providerId) && !liveEffortsUnpublished(providerId, model)) return false;
  if (isReasoningUnsupported(providerId, model)) return false;
  return !(providerId === "meta" && displayReasoningEfforts(providerId, model)?.length === 0);
}

function sendsEffortString({ providerId, model }: EffortPreflightRoute): boolean {
  if (usesLiveCatalog(providerId)) return true;
  const profile = resolveBuiltInProfile({ provider: providerId, model });
  return isEffortControlDialect(profile.reasoning.control.dialect);
}

function needsCeilingProbe(route: EffortPreflightRoute): boolean {
  if (!sendsEffortString(route)) return false;
  const { providerId, model, requested } = route;
  const published = modelCatalogFacts(providerId, model)?.reasoning;
  if (published?.supported === false) return false;
  if (route.rejectedEffort) return true;
  if (catalogEffortList(published?.supportedEfforts)?.length) return false;
  if (requested === "none" && omissionKeepsReasoning(providerId)) return needsOffProbe(providerId, model);
  if (!hasMainEffortKnowledge(providerId, model)) return lacksDeclaredEfforts(providerId, model);
  return resolvedMainEffort(providerId, model, requested) === undefined && probeOrder(route).length > 0;
}

function needsOffProbe(providerId: ProviderId, model: string): boolean {
  return mainEffortVerdict(providerId, model, "none") === undefined &&
    !routeReasoningIsMandatory(providerId, model);
}

function needsFloorProbe({ providerId, model, requested }: EffortPreflightRoute): boolean {
  if (!modelSupportsThinking(providerId, model) && !liveEffortsUnpublished(providerId, model)) return false;
  if (lacksDeclaredEfforts(providerId, model)) return true;
  const asksForFloor = rankOf(requested) <= rankOf("low");
  return asksForFloor && currentIsolatedSessionAffinity() !== undefined && !mainEffortFloorKnown(providerId, model);
}

function lacksDeclaredEfforts(providerId: ProviderId, model: string): boolean {
  if (providerId === "cline" && modelCatalogFacts("cline", model)?.reasoning?.supported !== undefined) return false;
  return !displayReasoningEfforts(providerId, model)?.length;
}

function ceilingOrder(requested: ReasoningEffort): readonly ReasoningEffort[] {
  const rank = rankOf(requested);
  const atOrBelow = CEILING_LADDER.filter((effort) => rankOf(effort) <= rank);
  const above = CEILING_LADDER.filter((effort) => rankOf(effort) > rank).reverse();
  return [...atOrBelow, ...above];
}

function recoveryOrder(route: EffortPreflightRoute, rejected: ReasoningEffort): readonly ReasoningEffort[] {
  if (rejected === "none") return [];
  const declared = hasMainEffortKnowledge(route.providerId, route.model)
    ? undefined : modelReasoningEfforts(route.providerId, route.model);
  return ceilingOrder(rejected).filter((effort) =>
    effort !== rejected && (!declared?.length || declared.includes(effort)),
  );
}

function candidateEfforts(route: EffortPreflightRoute): readonly ReasoningEffort[] {
  if (isSubagentProbe(route)) return FLOOR_LADDER;
  if (route.rejectedEffort) return recoveryOrder(route, route.rejectedEffort);
  if (route.requested === "none") return ["none"];
  return ceilingOrder(route.requested);
}

function probeOrder(route: EffortPreflightRoute): readonly ReasoningEffort[] {
  return candidateEfforts(route).filter((effort) =>
    mainEffortVerdict(route.providerId, route.model, effort) !== false,
  );
}

function settleProbedEfforts(
  route: EffortPreflightRoute,
  { accepted, rejected }: LadderResult,
): void {
  const { providerId, model } = route;
  const tracked = !isSubagentProbe(route) || hasMainEffortKnowledge(providerId, model);
  if (tracked) rememberMainRejections(providerId, model, rejected);
  if (!accepted) return;
  const observed = tracked
    ? rememberMainEffort(providerId, model, route.requested, accepted)
    : WIRE_EFFORT_SCALE.slice(rankOf(accepted));
  if (observed.some((effort) => effort !== "none")) {
    registerWireRejectionEfforts(providerId, model, observed, tracked ? rejectedMainEfforts(providerId, model) : undefined);
  }
  if (accepted !== "none") learnModelReasoningSupport(providerId, model);
}

function rememberProbeOutcome(key: string, result: LadderResult): void {
  probedKeys.delete(key);
  probedKeys.add(key);
  probeOutcomes.delete(key);
  probeOutcomes.set(key, result);
  while (probedKeys.size > MAX_PROBED_KEYS) {
    const oldest = probedKeys.keys().next().value!;
    probedKeys.delete(oldest);
    probeOutcomes.delete(oldest);
  }
}

function advertisedResult(
  route: EffortPreflightRoute,
  failed: ReasoningEffort,
  advertised: readonly string[],
  rejected: readonly ReasoningEffort[],
): LadderResult {
  const accepted = probeOrder(route).find((effort) => effort !== failed && advertised.includes(effort));
  if (accepted) rememberMainEffort(route.providerId, route.model, route.requested, accepted, advertised);
  const unadvertised = WIRE_EFFORT_SCALE.filter((effort) => !advertised.includes(effort));
  return { accepted, rejected: [...rejected, ...unadvertised] };
}

async function climbLadder(
  route: EffortPreflightRoute,
  probe: (effort: ReasoningEffort) => Promise<EffortProbeOutcome>,
): Promise<LadderResult> {
  const rejected = route.rejectedEffort ? [route.rejectedEffort] : [];
  for (const effort of probeOrder(route)) {
    const known = mainEffortVerdict(route.providerId, route.model, effort);
    const outcome = known ? "accepted" : await probe(effort);
    if (outcome === "accepted") return { accepted: effort, rejected };
    if (outcome === "abort") return { accepted: undefined, rejected };
    if (typeof outcome === "object" && !isSubagentProbe(route)) {
      return advertisedResult(route, effort, outcome.acceptedEfforts, rejected);
    }
    rejected.push(effort);
  }
  if (!isSubagentProbe(route) && route.requested !== "none") {
    markReasoningUnsupported(route.providerId, route.model);
  }
  return { accepted: undefined, rejected };
}

async function probeEffortLadder(
  route: EffortPreflightRoute,
  probe: (effort: ReasoningEffort) => Promise<EffortProbeOutcome>,
  key: string,
): Promise<LadderResult> {
  const result = await climbLadder(route, probe);
  rememberProbeOutcome(key, result);
  return result;
}

export async function runEffortPreflight(
  route: EffortPreflightRoute,
  probe: (effort: ReasoningEffort) => Promise<EffortProbeOutcome>,
): Promise<void> {
  if (!needsEffortPreflight(route)) return;
  const key = effortPreflightKey(route);
  const scopedKnown = scopedSubagentKnowledge(route);
  const settled = scopedKnown === undefined ? undefined : probeOutcomes.get(key);
  if (settled) {
    settleProbedEfforts(route, settled);
    return;
  }
  const pending = pendingProbes.get(key);
  if (pending) {
    const result = await pending;
    if (scopedKnown === false) settleProbedEfforts(route, result);
    return;
  }
  const run = Promise.resolve().then(() => probeEffortLadder(route, probe, key));
  pendingProbes.set(key, run);
  try {
    settleProbedEfforts(route, await run);
  } finally {
    if (pendingProbes.get(key) === run) pendingProbes.delete(key);
  }
}

export function resetEffortPreflightForTesting(): void {
  resetMainEffortKnowledge();
  probedKeys.clear();
  probeOutcomes.clear();
  pendingProbes.clear();
}

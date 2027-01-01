import { customDefinitionFor, customProfileSpecFor, usesLiveCatalog } from "./custom-profile-resolver.js";
import type {
  ProviderId,
  ReasoningEffort,
  ReasoningPreference,
} from "../types.js";
import type { ToolCallingMode } from "./tool-protocol.js";
import { WIRE_EFFORT_SCALE } from "./reasoning-controls.js";
import { catalogEffortList, type CatalogFacts } from "./catalog-facts.js";
import { modelFamilyFor } from "./model-families.js";
import { geminiThinkingSpec } from "./gemini-thinking.js";
import { isGrokProvider } from "./grok-family.js";
import { documentedGrokFacts } from "./grok-models.js";
import { GATEWAY_FAMILY_EXCLUDED_PROVIDERS } from "./provider-profile-layers.js";
import {
  endpointAcceptedEfforts,
  REASONING_PATTERNS,
} from "./reasoning-capability.js";
import {
  clampEffortToRoute,
  forgetNegativeControlDialect,
  negativeLearnedUnderAnotherDialect,
  routeControlDialect,
  setNegativeControlDialect,
  setRouteControlDialect,
} from "./route-dialect-registry.js";
import {
  clearPersistedLearnedRoutes,
  learnedRouteRejectedFields,
  clearPersistedLearnedRouteReasoning,
  learnSessionRejectedField,
  persistLearnedRoute,
  UNATTRIBUTED_CONTROL_DIALECT,
} from "./learned-capabilities.js";
import {
  capabilityKey,
  catalogFactsByRoute,
  catalogReasoningEfforts,
  catalogReasoningSupport,
  loadLearnedCapabilities,
  mandatoryReasoningRoutes,
  observedReasoningModels,
  providerModelCatalog,
  reasoningKey,
  reasoningUnsupportedModels,
  resetReasoningKnowledge as resetReasoningKnowledgeFromState,
  visionCapabilityCache,
  visionSubstitutions,
  wireRejectionEfforts,
} from "./capability/state.js";
import { registerModelVisionCapability } from "./capability/vision-registry.js";
import { catalogDeclaresMandatoryReasoning, catalogDrivesEffortLayer } from "./capability/catalog-trust.js";
import { resolveToolDialect } from "./capability/tool-dialect.js";
import { currentIsolatedSessionAffinity } from "./session-affinity.js";
import { documentedMistralReasoning } from "./mistral-models.js";
import { documentedMetaReasoning, metaModelReasoning } from "./meta-models.js";
import { riverModelFacts } from "./river-models.js";
import { sarvamModelFacts, sarvamReasoningEfforts } from "./sarvam-models.js";
import { subqEffectiveEffort, subqModelFacts } from "./subq-models.js";
import {
  antigravityModelEffort,
  antigravityModelEfforts,
  antigravityModelMetadata,
} from "./antigravity/antigravity-models.js";
import {
  isEffortControlDialect,
  isUntestedRung,
  mainEffortProbe,
  mainEffortVerdict,
  resetMainEffortKnowledge,
  resolvedMainEffort,
} from "./main-effort-discovery.js";
import { scopedModelCatalogFacts } from "./catalog-context.js";
import {
  rememberModelLimits,
  rememberedModelLimits,
  resetRememberedModelLimits,
} from "./model-limit-store.js";
export { resolveToolDialect };

export {
  clearLearnedVisionCapabilities,
  clearModelVisionCapabilities,
  learnModelVisionCapability,
  modelAcceptsImages,
  modelSupportsVision,
  modelVisionSupport,
  preferredVisionModel,
  visionCapabilitySource,
  visionEvidence,
  visionSubstitutionOrigin,
  warnOnUnknownProviderId,
} from "./capability/vision-registry.js";
export { isKnownPatternVisionModel } from "./capability/vision-patterns.js";
export { registerModelVisionCapability };
export {
  reloadLearnedCapabilities,
} from "./capability/state.js";

interface ScopedReasoningKnowledge {
  reasoningUnsupported?: true;
  reasoningMandatory?: true;
  reasoningObserved?: true;
  acceptedEfforts?: readonly string[];
  displayEfforts?: readonly string[] | undefined;
  declaredSupport?: boolean | undefined;
}

const scopedReasoningKnowledge = new Map<string, ScopedReasoningKnowledge>();
const MAX_SCOPED_REASONING_ROUTES = 512;

function scopedReasoningKey(provider: ProviderId, model: string): string | undefined {
  const scope = currentIsolatedSessionAffinity();
  return scope ? `${scope}\u0000${reasoningKey(provider, model)}` : undefined;
}

function scopedKnowledge(
  provider: ProviderId,
  model: string,
  create = true,
): ScopedReasoningKnowledge | undefined {
  const key = scopedReasoningKey(provider, model);
  if (!key) return undefined;
  let knowledge = scopedReasoningKnowledge.get(key);
  if (!knowledge && create) {
    loadLearnedCapabilities();
    const route = reasoningKey(provider, model);
    const efforts = wireRejectionEfforts.get(route);
    knowledge = {
      ...(reasoningUnsupportedModels.has(route) ? { reasoningUnsupported: true } : {}),
      ...(mandatoryReasoningRoutes.has(route) ? { reasoningMandatory: true } : {}),
      ...(observedReasoningModels.has(route) ? { reasoningObserved: true } : {}),
      ...(efforts?.length ? { acceptedEfforts: [...efforts] } : {}),
      displayEfforts: modelReasoningEfforts(provider, model) ?? endpointAcceptedEfforts(provider),
      declaredSupport: declaredThinkingSupport(provider, model),
    };
    scopedReasoningKnowledge.set(key, knowledge);
    while (scopedReasoningKnowledge.size > MAX_SCOPED_REASONING_ROUTES) {
      scopedReasoningKnowledge.delete(scopedReasoningKnowledge.keys().next().value!);
    }
  }
  if (knowledge) {
    scopedReasoningKnowledge.delete(key);
    scopedReasoningKnowledge.set(key, knowledge);
  }
  return knowledge;
}

export function resetReasoningKnowledge(): void {
  resetMainEffortKnowledge();
  scopedReasoningKnowledge.clear();
  resetReasoningKnowledgeFromState();
  resetRememberedModelLimits();
}

export function markReasoningUnsupported(
  provider: ProviderId,
  model: string,
): void {
  const scoped = scopedKnowledge(provider, model, true);
  if (scoped) {
    scoped.reasoningUnsupported = true;
    return;
  }
  const key = reasoningKey(provider, model);
  reasoningUnsupportedModels.add(key);
  const dialect = routeControlDialect(key) ?? UNATTRIBUTED_CONTROL_DIALECT;
  setNegativeControlDialect(key, dialect);
  learnRouteReasoningSupport(provider, model, false);
}

export function registerRouteControlDialect(
  provider: ProviderId,
  model: string,
  dialect: string,
): void {
  if (!model.trim()) return;
  setRouteControlDialect(reasoningKey(provider, model), dialect);
}

export function isReasoningUnsupported(
  provider: ProviderId,
  model: string,
): boolean {
  loadLearnedCapabilities();
  const scoped = scopedKnowledge(provider, model);
  if (scoped) return scoped.reasoningUnsupported === true;
  const key = reasoningKey(provider, model);
  if (!reasoningUnsupportedModels.has(key)) return false;
  if (negativeLearnedUnderAnotherDialect(key)) {
    reasoningUnsupportedModels.delete(key);
    forgetNegativeControlDialect(key);
    clearPersistedLearnedRouteReasoning(key);
    return false;
  }
  return true;
}

export function clearReasoningUnsupported(): void {
  reasoningUnsupportedModels.clear();
}

export function effectiveThinkingEffort(
  provider: ProviderId,
  model: string,
  thinking: ReasoningPreference | undefined,
): ReasoningEffort | undefined {
  if (provider === "antigravity") {
    if (!thinking?.enabled) return antigravityModelEffort(model);
    return enabledThinkingEffort(provider, model, thinking.effort);
  }
  if (usesLiveCatalog(provider)) return liveThinkingEffort(provider, model, thinking);
  if (isGrokProvider(provider)) {
    const efforts = displayReasoningEfforts(provider, model) ?? [];
    if (!thinking || !efforts.length) return undefined;
    if (!thinking.enabled) return efforts.includes("none") ? "none" : undefined;
    return clampEffortToRoute(thinking.effort, efforts);
  }
  if (provider === "subq") return subqEffectiveEffort(modelCatalogFacts(provider, model)?.reasoning, thinking);
  if (!thinking?.enabled) {
    if (provider !== "sarvam" || !routeReasoningIsMandatory(provider, model)) return undefined;
    const efforts = displayReasoningEfforts(provider, model);
    return efforts?.length ? clampEffortToRoute("none", efforts) : undefined;
  }
  if (isReasoningUnsupported(provider, model) || !modelSupportsThinking(provider, model)) return undefined;
  return enabledThinkingEffort(provider, model, thinking.effort);
}

function liveThinkingEffort(
  provider: ProviderId,
  model: string,
  thinking: ReasoningPreference | undefined,
): ReasoningEffort | undefined {
  if (!thinking) return undefined;
  const probe = mainEffortProbe(provider, model);
  if (probe) return probe;
  const efforts = displayReasoningEfforts(provider, model) ?? [];
  if (!thinking.enabled || thinking.effort === "none") return efforts.includes("none") ? "none" : undefined;
  return liveEnabledEffort(provider, model, thinking.effort, efforts.filter((effort) => effort !== "none"));
}

function liveEnabledEffort(
  provider: ProviderId,
  model: string,
  requested: ReasoningEffort,
  enabled: readonly string[],
): ReasoningEffort | undefined {
  if (!enabled.length) return undefined;
  const verified = resolvedMainEffort(provider, model, requested);
  if (enabled.includes(verified ?? "")) return verified;
  return isUntestedRung(provider, model, requested) ? requested : clampEffortToRoute(requested, enabled);
}

export function liveEffortsUnpublished(provider: ProviderId, model: string): boolean {
  if (!usesLiveCatalog(provider)) return false;
  const published = modelCatalogFacts(provider, model)?.reasoning;
  if (published?.supported === false || Array.isArray(published?.supportedEfforts)) return false;
  const definition = customDefinitionFor(provider);
  if (definition?.api === "anthropic-messages") return false;
  const configured = definition?.profile?.reasoning;
  if (configured?.generation === "none" || configured?.acceptedEfforts) return false;
  return !configured?.controlDialect || isEffortControlDialect(configured.controlDialect);
}

function probedLiveEfforts(provider: ProviderId, model: string): readonly string[] {
  const learned = learnedRouteEfforts(provider, model) ?? [];
  const offVerified = mainEffortVerdict(provider, model, "none") === true;
  return offVerified && !learned.includes("none") ? ["none", ...learned] : learned;
}

function enabledThinkingEffort(provider: ProviderId, model: string, effort: ReasoningEffort): ReasoningEffort | undefined {
  const efforts = displayReasoningEfforts(provider, model);
  if (provider === "meta" && publishedDisplayEfforts(provider, model)) return clampEffortToRoute(effort, efforts);
  const onlyEnabled = effort !== "none" && ["mistral", "sarvam", "opencode-go"].includes(provider);
  const accepted = onlyEnabled ? efforts?.filter((candidate) => candidate !== "none") : efforts;
  if (provider === "sarvam" && accepted?.length === 0) return undefined;
  return resolvedMainEffort(provider, model, effort) ?? clampEffortToRoute(effort, accepted);
}

export function registerRouteAcceptedEfforts(
  provider: ProviderId,
  model: string,
  efforts: readonly string[],
): void {
  if (!model.trim() || efforts.length === 0) return;
  catalogReasoningEfforts.set(reasoningKey(provider, model), [...efforts]);
}

export function registerWireRejectionEfforts(
  provider: ProviderId,
  model: string,
  efforts: readonly string[],
  rejected?: readonly string[],
): void {
  if (!model.trim() || efforts.length === 0) return;
  const scoped = scopedKnowledge(provider, model, true);
  if (scoped) {
    scoped.acceptedEfforts = [...efforts];
    return;
  }
  wireRejectionEfforts.set(reasoningKey(provider, model), [...efforts]);
  registerRouteAcceptedEfforts(provider, model, efforts);
  persistLearnedRoute(reasoningKey(provider, model), {
    acceptedEfforts: [...efforts],
    rejectedEfforts: rejected,
  });
}

export function learnRejectedEffort(
  provider: ProviderId,
  model: string,
  effort: ReasoningEffort,
): void {
  if (!model.trim()) return;
  const effective = displayReasoningEfforts(provider, model);
  if (!effective?.length) return;
  const reduced = effective.filter((value) => value !== effort);
  if (reduced.length === 0 || reduced.length === effective.length) return;
  registerWireRejectionEfforts(provider, model, reduced);
}

export function settleRouteEfforts(
  provider: ProviderId,
  model: string,
  requested: ReasoningEffort,
  succeeded: ReasoningEffort,
): void {
  if (!model.trim()) return;
  if (displayReasoningEfforts(provider, model) !== undefined) return;
  const rungIndex = WIRE_EFFORT_SCALE.indexOf(succeeded);
  const requestedIndex = WIRE_EFFORT_SCALE.indexOf(requested);
  if (rungIndex < 0 || requestedIndex < 0) return;
  const vocabulary =
    rungIndex < requestedIndex
      ? WIRE_EFFORT_SCALE.slice(0, rungIndex + 1)
      : WIRE_EFFORT_SCALE.slice(rungIndex);
  registerWireRejectionEfforts(provider, model, vocabulary);
}

export function markReasoningMandatory(
  provider: ProviderId,
  model: string,
): void {
  if (!model.trim()) return;
  const scoped = scopedKnowledge(provider, model, true);
  if (scoped) {
    scoped.reasoningMandatory = true;
    delete scoped.reasoningUnsupported;
    scoped.reasoningObserved = true;
    return;
  }
  const key = reasoningKey(provider, model);
  mandatoryReasoningRoutes.add(key);
  reasoningUnsupportedModels.delete(key);
  catalogReasoningSupport.set(key, true);
  observedReasoningModels.add(key);
  persistLearnedRoute(key, { reasoning: true, reasoningMandatory: true });
}

export function routeReasoningIsMandatory(
  provider: ProviderId,
  model: string,
): boolean {
  if (
    catalogDeclaresMandatoryReasoning(provider) &&
    modelCatalogFacts(provider, model)?.reasoning?.mandatory === true
  ) return true;
  if (provider === "meta") {
    const mandatory = metaModelReasoning(model, modelCatalogFacts(provider, model)?.reasoning)?.mandatory;
    if (mandatory !== undefined) return mandatory;
  }
  if (provider === "mistral") {
    const reasoning = modelCatalogFacts(provider, model)?.reasoning ?? documentedMistralReasoning(model);
    if (reasoning?.mandatory === true) return true;
  }
  const scoped = scopedKnowledge(provider, model);
  if (scoped) return scoped.reasoningMandatory === true;
  return mandatoryReasoningRoutes.has(reasoningKey(provider, model));
}

export function learnedRouteEfforts(
  provider: ProviderId,
  model: string,
): readonly string[] | undefined {
  const scoped = scopedKnowledge(provider, model);
  if (scoped) return scoped.acceptedEfforts;
  const efforts = wireRejectionEfforts.get(reasoningKey(provider, model));
  return efforts?.length ? efforts : undefined;
}

export function scopedRuntimeReasoningEffortsKnown(
  provider: ProviderId,
  model: string,
): boolean | undefined {
  const key = scopedReasoningKey(provider, model);
  if (!key) return undefined;
  return Boolean(scopedReasoningKnowledge.get(key)?.acceptedEfforts?.length);
}

export function learnModelReasoningSupport(
  provider: ProviderId,
  model: string,
): void {
  if (!model.trim()) return;
  const scoped = scopedKnowledge(provider, model, true);
  if (scoped) {
    scoped.reasoningObserved = true;
    return;
  }
  registerModelReasoningSupport(provider, model, true);
}

export function clearReasoningRejection(
  provider: ProviderId,
  model: string,
): void {
  const scoped = scopedKnowledge(provider, model);
  if (scoped) {
    delete scoped.reasoningUnsupported;
    return;
  }
  const key = reasoningKey(provider, model);
  reasoningUnsupportedModels.delete(key);
  clearPersistedLearnedRouteReasoning(key);
}

export function registerModelReasoningSupport(
  provider: ProviderId,
  model: string,
  supported: boolean,
): void {
  if (!model.trim()) return;
  catalogReasoningSupport.set(reasoningKey(provider, model), supported);
}

export function learnModelEmitsReasoning(
  provider: ProviderId,
  model: string,
): void {
  if (!model.trim()) return;
  const scoped = scopedKnowledge(provider, model, true);
  if (scoped) {
    scoped.reasoningObserved = true;
    return;
  }
  observedReasoningModels.add(reasoningKey(provider, model));
}

export type ReasoningEvidence =
  "rejected" | "observed" | "catalog" | "pattern" | "family" | "endpoint" | "unknown";

function familyForProvider(provider: ProviderId, model: string) {
  if (usesLiveCatalog(provider)) return undefined;
  if (provider === "mistral" || provider === "river" || provider === "sarvam" || provider === "constellation" || provider === "hinoki" || provider === "opencode-go") return undefined;
  const family = modelFamilyFor(model);
  const providerExcluded =
    family?.id === "mimo-v2" && provider !== "mimo";
  const gatewayExcluded = GATEWAY_FAMILY_EXCLUDED_PROVIDERS[
    family?.id ?? ""
  ]?.includes(provider);
  return providerExcluded || gatewayExcluded ? undefined : family;
}

export function modelReasoningEvidence(
  provider: ProviderId,
  model: string,
): ReasoningEvidence {
  const scoped = scopedKnowledge(provider, model);
  if (scoped?.reasoningUnsupported) return "rejected";
  if (scoped?.reasoningObserved) return "observed";
  const key = reasoningKey(provider, model);
  if (!scoped && reasoningUnsupportedModels.has(key)) return "rejected";
  if (!scoped && observedReasoningModels.has(key)) return "observed";
  if (catalogReasoningSupport.has(key)) return "catalog";
  const facts = modelCatalogFacts(provider, model);
  if (facts?.reasoning?.supported !== undefined) return "catalog";
  if (catalogAdvertisedEfforts(provider, model) !== undefined) return "catalog";
  if (provider === "meta" && documentedMetaReasoning(model) !== undefined) return "pattern";
  const patterns = REASONING_PATTERNS[provider] ?? [];
  if (patterns.some((pattern) => pattern.test(model))) return "pattern";
  if (familyForProvider(provider, model)) return "family";
  return endpointAcceptedEfforts(provider) ? "endpoint" : "unknown";
}

export function modelSupportsThinking(
  provider: ProviderId,
  model: string,
): boolean {
  if (
    (provider === "meta" || provider === "mistral" || provider === "cline" || provider === "river" || provider === "sarvam" || provider === "constellation" || provider === "hinoki") &&
    modelCatalogFacts(provider, model)?.reasoning?.supported === false
  ) return false;
  loadLearnedCapabilities();
  const scoped = scopedKnowledge(provider, model);
  if (scoped?.reasoningUnsupported) return false;
  if (scoped?.reasoningObserved) return true;
  const key = reasoningKey(provider, model);
  if (!scoped && reasoningUnsupportedModels.has(key)) return false;
  if (!scoped && observedReasoningModels.has(key)) return true;
  if (scoped && !usesLiveCatalog(provider)) return scoped.declaredSupport === true;
  return declaredThinkingSupport(provider, model);
}

function declaredThinkingSupport(provider: ProviderId, model: string): boolean {
  if (usesLiveCatalog(provider)) {
    const configured = customProfileSpecFor(provider)?.reasoning;
    const published = modelCatalogFacts(provider, model)?.reasoning;
    if (configured?.generation === "none" || published?.supported === false) return false;
    return published?.supported === true || Boolean(configured?.acceptedEfforts?.some((effort) => effort !== "none"));
  }
  if (provider === "antigravity") return antigravityModelMetadata(model).supportsThinking;
  if (provider === "meta") {
    const supported = metaModelReasoning(model, modelCatalogFacts(provider, model)?.reasoning)?.supported;
    if (supported !== undefined) return supported;
  }
  if (provider === "river") {
    const declared = modelCatalogFacts(provider, model)?.reasoning?.supported;
    if (declared !== undefined) return declared;
  }
  if (provider === "sarvam") return modelCatalogFacts(provider, model)?.reasoning?.supported === true;
  if (provider === "cline") {
    const declared = modelCatalogFacts(provider, model)?.reasoning?.supported;
    if (declared !== undefined) return declared;
  }
  if (provider === "mistral") {
    const reasoning = modelCatalogFacts(provider, model)?.reasoning ?? documentedMistralReasoning(model);
    if (reasoning?.supported !== undefined) return reasoning.supported;
  }
  const key = reasoningKey(provider, model);
  const declared = catalogReasoningSupport.get(key);
  if (declared !== undefined) return declared;
  const facts = modelCatalogFacts(provider, model);
  if (facts?.reasoning?.supported !== undefined) return facts.reasoning.supported;
  if (catalogAdvertisedEfforts(provider, model) !== undefined) return true;
  if (provider === "gemini") return geminiThinkingSpec(model).control !== "none";
  if (familyForProvider(provider, model)) return true;
  const patterns = REASONING_PATTERNS[provider];
  if (patterns === undefined) return true;
  if (patterns.some((pattern) => pattern.test(model))) return true;
  return endpointAcceptedEfforts(provider) !== undefined;
}

function publishedDisplayEfforts(provider: ProviderId, model: string): readonly string[] | undefined {
  if (!usesLiveCatalog(provider) && !["meta", "subq", "grok", "supergrok", "opencode-go"].includes(provider)) return undefined;
  const published = modelCatalogFacts(provider, model)?.reasoning;
  const configured = customProfileSpecFor(provider)?.reasoning;
  if (published?.supported === false || configured?.generation === "none" || configured?.controlDialect === "none") return [];
  if (configured?.acceptedEfforts) return configured.acceptedEfforts;
  if (Array.isArray(published?.supportedEfforts)) return published.supportedEfforts;
  return provider === "meta" ? undefined : [];
}

function fallbackDisplayEfforts(provider: ProviderId, model: string): readonly string[] | undefined {
  if (provider === "mistral" && modelCatalogFacts(provider, model)?.reasoning?.supported === false) return [];
  const efforts = learnedRouteEfforts(provider, model) ?? modelReasoningEfforts(provider, model);
  return provider === "meta" || provider === "mistral" ? efforts : efforts ?? endpointAcceptedEfforts(provider);
}

export function displayReasoningEfforts(provider: ProviderId, model: string): readonly string[] | undefined {
  if (liveEffortsUnpublished(provider, model)) return probedLiveEfforts(provider, model);
  const published = publishedDisplayEfforts(provider, model);
  if (published) return published;
  const scoped = provider === "meta" ? undefined : scopedKnowledge(provider, model);
  if (provider === "sarvam" && modelCatalogFacts(provider, model)?.reasoning?.supported === false) return [];
  if (scoped) return scoped.acceptedEfforts ?? scoped.displayEfforts;
  return fallbackDisplayEfforts(provider, model);
}

const unavailableModels = new Set<string>();

export function registerProviderModels(
  provider: ProviderId,
  models: readonly string[],
): void {
  if (models.length === 0) return;
  providerModelCatalog.set(
    provider,
    new Set(models.map((model) => model.trim().toLowerCase())),
  );
}

export interface CatalogModel {
  readonly id: string;
  readonly vision?: boolean | undefined;
  readonly reasoning?: boolean | undefined;
  readonly reasoningEfforts?: readonly string[] | undefined;
  readonly facts?: CatalogFacts | undefined;
}

function catalogFactsKey(provider: ProviderId | string, model: string): string {
  return `${provider}:${model.trim().toLowerCase()}`;
}

export function registerModelCatalogFacts(
  provider: ProviderId,
  facts: CatalogFacts,
): void {
  if (!facts.id.trim()) return;
  catalogFactsByRoute.set(catalogFactsKey(provider, facts.id), facts);
}

function lookupRouteCatalogFacts(
  provider: ProviderId | string,
  model: string,
  scope: ReadonlyMap<string, CatalogFacts> | undefined,
): CatalogFacts | undefined {
  const get = (key: string): CatalogFacts | undefined =>
    scope ? scope.get(key) : catalogFactsByRoute.get(catalogFactsKey(provider, key));
  const key = model.trim().toLowerCase();
  const short = key.replace(/^accounts\/fireworks\/(?:models|routers)\//, "");
  const facts = get(key) ?? (short !== key ? get(short) : undefined);
  if (!facts || facts.contextTokens !== undefined || !facts.canonicalModel) return facts;
  const canonical = get(facts.canonicalModel.trim().toLowerCase());
  return canonical?.contextTokens !== undefined ? { ...facts, contextTokens: canonical.contextTokens } : facts;
}

export function modelCatalogFacts(
  provider: ProviderId | string,
  model: string,
): CatalogFacts | undefined {
  const scope = scopedModelCatalogFacts(provider);
  const facts = lookupRouteCatalogFacts(provider, model, scope);
  if (provider === "river") return riverModelFacts(model, facts);
  if (provider === "grok") return facts ?? documentedGrokFacts(model);
  if (provider === "subq") return subqModelFacts(model, facts);
  if (provider === "sarvam") {
    const remembered = !scope && facts?.contextTokens === undefined ? rememberedModelLimits(provider, model) : undefined;
    return sarvamModelFacts(model, remembered ? { ...remembered, ...facts, id: model } : facts);
  }
  return facts;
}

export function registerModelCatalogLimits(
  provider: ProviderId,
  facts: readonly CatalogFacts[],
): void {
  for (const entry of facts) registerModelCatalogFacts(provider, entry);
  rememberCatalogLimits(provider, facts);
}

function rememberCatalogLimits(
  provider: ProviderId,
  facts: readonly CatalogFacts[],
): void {
  rememberModelLimits(
    provider,
    facts.map((entry) => ({
      model: entry.id,
      contextTokens: entry.contextTokens,
      maxOutputTokens: entry.maxOutputTokens,
    })),
  );
}

export function clearModelCatalogFacts(): void {
  catalogFactsByRoute.clear();
  resetRememberedModelLimits();
}

export function registerModelReasoningEfforts(
  provider: ProviderId,
  model: string,
  efforts: readonly string[],
): void {
  const normalized = efforts
    .map((effort) => effort.trim().toLowerCase())
    .filter(Boolean);
  if (normalized.length === 0) return;
  catalogReasoningEfforts.set(reasoningKey(provider, model), normalized);
}

export function catalogAdvertisedEfforts(
  provider: ProviderId,
  model: string,
): readonly string[] | undefined {
  if (usesLiveCatalog(provider)) return publishedDisplayEfforts(provider, model);
  if (provider === "meta") {
    const reasoning = modelCatalogFacts(provider, model)?.reasoning;
    if (reasoning?.supported === false) return [];
    if (Array.isArray(reasoning?.supportedEfforts)) return reasoning.supportedEfforts;
  }
  if (provider === "constellation" || provider === "hinoki") {
    const reasoning = modelCatalogFacts(provider, model)?.reasoning;
    if (reasoning?.supported === false) return [];
    return wireRejectionEfforts.get(reasoningKey(provider, model)) ?? catalogEffortList(reasoning?.supportedEfforts);
  }
  if (provider === "river") {
    const reasoning = modelCatalogFacts(provider, model)?.reasoning;
    return reasoning?.supported === false ? [] : catalogEffortList(reasoning?.supportedEfforts);
  }
  if (provider === "sarvam") return sarvamReasoningEfforts(modelCatalogFacts(provider, model));
  if (provider === "cline") {
    const reasoning = modelCatalogFacts(provider, model)?.reasoning;
    if (reasoning?.supported === false) return [];
    if (reasoning?.supported !== undefined || reasoning?.supportedEfforts !== undefined) {
      const efforts = catalogEffortList(reasoning.supportedEfforts);
      return efforts
        ? wireRejectionEfforts.get(reasoningKey(provider, model)) ?? efforts
        : [];
    }
  }
  if (provider === "mistral") {
    const reasoning = modelCatalogFacts(provider, model)?.reasoning;
    if (reasoning?.supported === false) return [];
    return catalogEffortList((reasoning ?? documentedMistralReasoning(model))?.supportedEfforts);
  }
  if (provider === "antigravity") {
    const reasoning = modelCatalogFacts(provider, model)?.reasoning;
    if (reasoning?.supported === false) return [];
    const efforts = catalogEffortList(reasoning?.supportedEfforts);
    if (efforts?.length) return efforts;
  }
  const key = reasoningKey(provider, model);
  const registered = catalogReasoningEfforts.get(key);
  if (registered?.length) return registered;
  const facts = modelCatalogFacts(provider, model);
  const efforts = catalogEffortList(facts?.reasoning?.supportedEfforts);
  return efforts?.length ? efforts : undefined;
}

export function modelReasoningEfforts(
  provider: ProviderId,
  model: string,
): readonly string[] | undefined {
  loadLearnedCapabilities();
  if (provider === "meta") {
    const reasoning = metaModelReasoning(model, modelCatalogFacts(provider, model)?.reasoning);
    if (reasoning?.supported === false) return [];
    const efforts = reasoning?.supportedEfforts;
    return Array.isArray(efforts) ? efforts : undefined;
  }
  if (provider === "mistral") {
    const facts = modelCatalogFacts(provider, model)?.reasoning;
    if (facts?.supported === false) return [];
    return catalogEffortList((facts ?? documentedMistralReasoning(model))?.supportedEfforts);
  }
  const advertised = catalogAdvertisedEfforts(provider, model);
  if (advertised !== undefined) return advertised;
  if (provider === "antigravity") return antigravityModelEfforts(model);
  if (provider === "gemini") {
    const { efforts } = geminiThinkingSpec(
      model,
      modelCatalogFacts(provider, model)?.reasoning?.supported,
    );
    return efforts.length > 0 ? efforts : undefined;
  }
  const family = familyForProvider(provider, model);
  return family && family.acceptedEfforts.length > 0
    ? family.acceptedEfforts
    : undefined;
}

export function modelReasoningIsMandatory(model: string): boolean {
  return modelFamilyFor(model)?.generation === "mandatory";
}

export function clearModelReasoningEfforts(): void {
  catalogReasoningEfforts.clear();
}

export function registerModelCatalog(
  provider: ProviderId,
  models: readonly CatalogModel[],
): void {
  if (usesLiveCatalog(provider) || (provider === "meta" && models.length > 0)) {
    providerModelCatalog.delete(provider);
    for (const key of catalogFactsByRoute.keys()) {
      if (!key.startsWith(`${provider}:`)) continue;
      catalogFactsByRoute.delete(key);
      const route = reasoningKey(provider, key.slice(provider.length + 1));
      catalogReasoningEfforts.delete(route);
      catalogReasoningSupport.delete(route);
      if (visionCapabilityCache.get(key)?.source === "provider") visionCapabilityCache.delete(key);
    }
  }
  registerProviderModels(
    provider,
    models.map((model) => model.id).filter((id) => id.length > 0),
  );
  for (const model of models) {
    if (!model.id) continue;
    if (provider === "meta" || provider === "cline" || provider === "constellation" || provider === "hinoki" || provider === "opencode-go" || catalogDrivesEffortLayer(provider)) {
      catalogReasoningEfforts.delete(reasoningKey(provider, model.id));
      catalogReasoningSupport.delete(reasoningKey(provider, model.id));
    }
    if (model.facts) registerModelCatalogFacts(provider, model.facts);
    if (model.reasoningEfforts?.length) {
      registerModelReasoningEfforts(provider, model.id, model.reasoningEfforts);
    }
    if (model.reasoning !== undefined) {
      registerModelReasoningSupport(provider, model.id, model.reasoning);
    }
    if (model.vision === undefined) continue;
    registerModelVisionCapability({
      provider,
      model: model.id,
      vision: model.vision,
      source: "provider",
    });
  }
  if (!usesLiveCatalog(provider) && provider !== "meta") {
    rememberCatalogLimits(
      provider,
      models.flatMap((model) => (model.id && model.facts ? [model.facts] : [])),
    );
  }
}

export function providerModelIsKnown(
  provider: ProviderId,
  model: string,
): boolean | undefined {
  const catalog = providerModelCatalog.get(provider);
  if (!catalog) return undefined;
  return catalog.has(model.trim().toLowerCase());
}

export function markModelUnavailable(
  provider: ProviderId,
  model: string,
): void {
  unavailableModels.add(capabilityKey(provider, model));
}

export function isModelUnavailable(
  provider: ProviderId,
  model: string,
): boolean {
  return unavailableModels.has(capabilityKey(provider, model));
}

export function recordVisionSubstitution(
  provider: ProviderId,
  substitute: string,
  original: string,
): void {
  visionSubstitutions.set(capabilityKey(provider, substitute), original);
}

export function clearProviderModelKnowledge(): void {
  providerModelCatalog.clear();
  unavailableModels.clear();
  visionSubstitutions.clear();
}

export function learnRouteReasoningSupport(
  provider: ProviderId,
  model: string,
  reasoning: boolean,
): void {
  if (!model.trim()) return;
  const key = reasoningKey(provider, model);
  if (!reasoning) {
    clearPersistedLearnedRouteReasoning(key);
    return;
  }
  persistLearnedRoute(key, { reasoning });
}

export function learnRouteAcceptedEfforts(
  provider: ProviderId,
  model: string,
  acceptedEfforts: readonly string[],
): void {
  const normalized = acceptedEfforts
    .map((effort) => effort.trim().toLowerCase())
    .filter(Boolean);
  if (normalized.length === 0) return;
  persistLearnedRoute(reasoningKey(provider, model), {
    acceptedEfforts: normalized,
  });
}

export function learnRouteRejectedField(
  provider: ProviderId,
  model: string,
  field: string,
): void {
  if (!model.trim()) return;
  learnSessionRejectedField(reasoningKey(provider, model), field);
}

export function clearLearnedRouteCapabilities(): void {
  clearPersistedLearnedRoutes();
}

export { learnedRouteRejectedFields };

export type VisionSupport = "yes" | "no" | "unknown";

export type VisionEvidence = "observed" | "pattern" | "none";

export function modelSupportsNativeTools(
  provider: ProviderId,
  model: string,
  toolCalling?: ToolCallingMode,
): boolean {
  return resolveToolDialect(provider, model, toolCalling) !== "none";
}

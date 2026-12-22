import type { ReasoningEffort, ReasoningPreference } from "../types.js";
import { asRecord, parseCatalogFacts, type CatalogFacts, type CatalogReasoningFacts, type CatalogSupportedEfforts } from "./catalog-facts.js";
import { clampEffortToRoute } from "./route-dialect-registry.js";

export const SUBQ_SAVANT = "subq-savant-1.4";
export const SUBQ_SAVANT_ALIAS = "subq-savant-latest";
export const SUBQ_FALLBACK_MODELS = [SUBQ_SAVANT, "subq-savant-1.5", SUBQ_SAVANT_ALIAS] as const;
export const SUBQ_SAVANT_PATTERNS = SUBQ_FALLBACK_MODELS.map((id) => new RegExp(`^${id.replaceAll(".", "\\.")}$`));
export const SUBQ_RESPONSES_DOC = "https://docs.subq.ai/endpoints/responses-api/";
const SUBQ_EFFORTS = ["low", "high", "max"] as const;
const SAVANT_ID = /^subq-savant-(?!.*-free$)[a-z0-9][a-z0-9.-]*$/;

function savantDefaults(model: string, discovered: boolean): CatalogFacts | undefined {
  if (!SAVANT_ID.test(model)) return undefined;
  if (!discovered && !SUBQ_FALLBACK_MODELS.some((id) => id === model)) return undefined;
  return {
    id: model,
    contextTokens: 4_000_000,
    maxOutputTokens: 128_000,
    reasoning: {
      supported: true,
      mandatory: true,
      defaultEnabled: true,
      defaultEffort: "high",
      supportedEfforts: SUBQ_EFFORTS,
    },
    vision: true,
    tools: true,
    toolChoices: ["auto", "none"],
  };
}

function subqAcceptedEfforts(efforts: CatalogSupportedEfforts | undefined): readonly ReasoningEffort[] | undefined {
  if (efforts === undefined || efforts === "any") return undefined;
  const declared = efforts.map((effort) => effort.trim().toLowerCase());
  return SUBQ_EFFORTS.filter((effort) => declared.includes(effort));
}

function mergeReasoning(live: CatalogReasoningFacts | undefined, defaults: CatalogReasoningFacts | undefined): CatalogReasoningFacts | undefined {
  if (!live) return defaults;
  if (live.supported === false) return { supported: false, supportedEfforts: [], mandatory: false };
  const supportedEfforts = subqAcceptedEfforts(live.supportedEfforts) ?? defaults?.supportedEfforts;
  const merged = { ...defaults, ...live, supportedEfforts };
  return { ...merged, defaultEffort: subqEffectiveEffort(merged, undefined) };
}

export function subqModelFacts(model: string, live?: CatalogFacts): CatalogFacts | undefined {
  const defaults = savantDefaults(model, live !== undefined);
  if (!live) return defaults;
  return { ...defaults, ...live, reasoning: mergeReasoning(live.reasoning, defaults?.reasoning) };
}

export function subqEffectiveEffort(facts: CatalogReasoningFacts | undefined, thinking: ReasoningPreference | undefined): ReasoningEffort | undefined {
  if (!facts) return undefined;
  const allowed = subqAcceptedEfforts(facts.supportedEfforts);
  if (!allowed?.length) return undefined;
  if (thinking?.enabled && thinking.effort !== "none") return clampEffortToRoute(thinking.effort, allowed);
  if (!facts.mandatory && !facts.defaultEnabled) return undefined;
  const preferred = allowed.find((effort) => effort === facts.defaultEffort?.toLowerCase());
  return preferred ?? clampEffortToRoute("high", allowed);
}

function supportsResponses(id: string, endpoints: unknown): boolean {
  if (Array.isArray(endpoints)) {
    return endpoints.some((endpoint) => typeof endpoint === "string" && /(?:^|\/)responses\/?$/i.test(endpoint));
  }
  return SAVANT_ID.test(id);
}

function catalogReasoning(raw: Record<string, unknown>, parsed: CatalogFacts): CatalogReasoningFacts | undefined {
  const nested = asRecord(raw.reasoning);
  if (raw.supports_reasoning === false || raw.reasoning === false || nested?.supported === false) return { supported: false };
  const declared = nested?.supported_efforts ?? raw.supported_reasoning_efforts;
  if (!Array.isArray(declared)) return parsed.reasoning;
  const supportedEfforts = declared.filter((value): value is string => typeof value === "string");
  return { ...parsed.reasoning, supportedEfforts };
}

export function parseSubqCatalogEntry(entry: unknown): CatalogFacts | undefined {
  const raw = asRecord(entry);
  if (typeof raw?.id !== "string" || !supportsResponses(raw.id, raw.supported_endpoints ?? raw.endpoints)) return undefined;
  const parsed = parseCatalogFacts(raw);
  if (!parsed) return undefined;
  const tools = raw.supports_tools ?? raw.tools;
  return subqModelFacts(parsed.id, {
    ...parsed,
    reasoning: catalogReasoning(raw, parsed),
    ...(typeof tools === "boolean" ? { tools } : {}),
  });
}

import type { ReasoningEffort, ReasoningPreference } from "../types.js";
import { parseCatalogFacts, type CatalogFacts, type CatalogReasoningFacts, type CatalogSupportedEfforts } from "./catalog-facts.js";
import { clampEffortToRoute } from "./route-dialect-registry.js";

export const SUBQ_SAVANT = "subq-savant-1.4";
export const SUBQ_SAVANT_ALIAS = "subq-savant-latest";
export const SUBQ_FALLBACK_MODELS = [SUBQ_SAVANT, SUBQ_SAVANT_ALIAS] as const;
export const SUBQ_RESPONSES_DOC = "https://docs.subq.ai/endpoints/responses-api/";
const SUBQ_EFFORTS = ["low", "high", "max"] as const;

function documentedFacts(model: string): CatalogFacts | undefined {
  if (model !== SUBQ_SAVANT && model !== SUBQ_SAVANT_ALIAS) return undefined;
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

function subqAcceptedEfforts(efforts: CatalogSupportedEfforts | undefined): readonly string[] | undefined {
  if (efforts === undefined || efforts === "any") return undefined;
  const declared = efforts.map((effort) => effort.trim().toLowerCase());
  return SUBQ_EFFORTS.filter((effort) => declared.includes(effort));
}

function mergeReasoning(live: CatalogReasoningFacts | undefined, documented: CatalogReasoningFacts | undefined): CatalogReasoningFacts | undefined {
  if (!live) return documented;
  if (live.supported === false) return { supported: false, supportedEfforts: [], mandatory: false };
  return {
    ...documented,
    ...live,
    supportedEfforts: subqAcceptedEfforts(live.supportedEfforts) ?? documented?.supportedEfforts,
  };
}

export function subqModelFacts(model: string, live?: CatalogFacts): CatalogFacts | undefined {
  const documented = documentedFacts(model);
  if (!live) return documented;
  return { ...documented, ...live, reasoning: mergeReasoning(live.reasoning, documented?.reasoning) };
}

export function subqEffectiveEffort(facts: CatalogReasoningFacts | undefined, thinking: ReasoningPreference | undefined): ReasoningEffort | undefined {
  const allowed = subqAcceptedEfforts(facts?.supportedEfforts);
  if (!allowed?.length) return undefined;
  if (thinking?.enabled && thinking.effort !== "none") return clampEffortToRoute(thinking.effort, allowed);
  if (!facts?.mandatory && !facts?.defaultEnabled) return undefined;
  return clampEffortToRoute("high", facts.defaultEffort && allowed.includes(facts.defaultEffort) ? [facts.defaultEffort] : allowed);
}

function supportsResponses(id: string, endpoints: unknown): boolean {
  if (Array.isArray(endpoints)) {
    return endpoints.some((endpoint) => typeof endpoint === "string" && /(?:^|\/)responses\/?$/i.test(endpoint));
  }
  return /^subq-savant-(?!.*-free$)[a-z0-9.-]+$/.test(id);
}

export function parseSubqCatalogEntry(entry: unknown): CatalogFacts | undefined {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
  const raw = entry as Record<string, unknown>;
  if (typeof raw.id !== "string" || !supportsResponses(raw.id, raw.supported_endpoints ?? raw.endpoints)) return undefined;
  const parsed = parseCatalogFacts(raw);
  if (!parsed) return undefined;
  const tools = raw.supports_tools ?? raw.tools;
  return subqModelFacts(parsed.id, typeof tools === "boolean" ? { ...parsed, tools } : parsed);
}

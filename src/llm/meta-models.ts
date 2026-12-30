import { asRecord, catalogEntriesFromPayload, parseCatalogFacts, type CatalogFacts, type CatalogReasoningFacts } from "./catalog-facts.js";
import { EFFORT_SCALE } from "./reasoning-controls.js";

const REASONING_MODELS = /^(?:muse-wonder-1\.0|muse-ember-1\.[01]|muse-spark-1\.[123](?:-contributor)?)$/i;
const MEDIA_MODELS = /^(?:muse-(?:image-[12]|video-2|voice-transcribe-1|realtime-voice-1)\.0|sam-3\.1)$/i;
const EFFORTS = EFFORT_SCALE.filter((effort) => effort !== "none");

export function documentedMetaLimits(model: string) {
  const id = model.trim();
  if (!REASONING_MODELS.test(id)) return undefined;
  return {
    contextTokens: 1_048_576,
    ...(/^muse-ember-/i.test(id) ? { outputTokens: 524_288 } : {}),
  };
}

export function documentedMetaReasoning(model: string): CatalogReasoningFacts | undefined {
  const id = model.trim().toLowerCase();
  if (MEDIA_MODELS.test(id)) return { supported: false, mandatory: false, supportedEfforts: [] };
  if (!REASONING_MODELS.test(id)) return undefined;
  const spark = id.startsWith("muse-spark-");
  return {
    supported: true,
    mandatory: true,
    supportedEfforts: spark && id !== "muse-spark-1.3" ? EFFORTS.filter((level) => level !== "max") : EFFORTS,
    defaultEffort: spark ? "high" : "max",
  };
}

export function metaModelReasoning(
  model: string,
  published?: CatalogReasoningFacts,
): CatalogReasoningFacts | undefined {
  const documented = documentedMetaReasoning(model);
  if (!published) return documented;
  if (published.supported === false) return { supported: false, mandatory: false, supportedEfforts: [] };
  const merged = { ...documented, ...published };
  const efforts = merged.supportedEfforts;
  if (!Array.isArray(efforts)) return merged;
  return {
    ...merged,
    mandatory: published.mandatory ?? (efforts.length > 0 && !efforts.includes("none")),
    defaultEffort: merged.defaultEffort && efforts.includes(merged.defaultEffort) ? merged.defaultEffort : undefined,
  };
}

function effortName(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim().toLowerCase() : undefined;
}

function variantEfforts(value: unknown): readonly string[] | undefined {
  const variants = asRecord(value);
  if (!variants) return undefined;
  const levels = new Set<string>();
  for (const [label, raw] of Object.entries(variants)) {
    const variant = asRecord(raw);
    if (!variant || variant.disabled === true) continue;
    const level = effortName(variant.reasoningEffort ?? variant.reasoning_effort ?? label);
    if (level) levels.add(level);
  }
  return EFFORT_SCALE.filter((level) => levels.has(level));
}

function clientFacts(id: string, row: unknown): CatalogFacts | undefined {
  const client = asRecord(asRecord(asRecord(row)?.metadata)?.["muse-code"]);
  if (!client || MEDIA_MODELS.test(id)) return undefined;
  const output = asRecord(client.modalities)?.output;
  if (Array.isArray(output) && !output.includes("text")) return undefined;
  const options = asRecord(client.options);
  const efforts = variantEfforts(client.variants);
  const defaultEffort = effortName(options?.reasoningEffort);
  const reasoning = client.reasoning === false || efforts === undefined ? client.reasoning : {
    supported_efforts: efforts,
    ...(options?.forceReasoning === true ? { mandatory: true } : {}),
    ...(defaultEffort && efforts.includes(defaultEffort) ? { default_effort: defaultEffort } : {}),
  };
  return parseCatalogFacts({ id, limit: client.limit, modalities: client.modalities, tools: client.tool_call, reasoning });
}

function supplement(facts: CatalogFacts, extra: CatalogFacts | undefined): CatalogFacts {
  if (!extra) return facts;
  const direct = facts.reasoning;
  const useDirect = direct?.supported === false || direct?.supportedEfforts !== undefined;
  const reasoning = useDirect || !extra.reasoning ? direct : { ...extra.reasoning, ...direct };
  return { ...extra, ...facts, ...(reasoning ? { reasoning } : {}) };
}

function directFacts(row: unknown): CatalogFacts | undefined {
  const facts = parseCatalogFacts(row);
  if (!facts || facts.reasoning?.supported === false) return facts;
  const raw = asRecord(row);
  const levels = raw?.supported_reasoning_efforts ?? raw?.reasoning_efforts;
  const declared = facts.reasoning?.supportedEfforts;
  const values = declared ?? levels;
  if (!Array.isArray(values)) return facts;
  const levelsSet = new Set(values.map(effortName));
  const supportedEfforts = EFFORT_SCALE.filter((effort) => levelsSet.has(effort));
  const defaultEffort = effortName(facts.reasoning?.defaultEffort);
  return {
    ...facts,
    reasoning: {
      supported: true,
      ...facts.reasoning,
      supportedEfforts,
      defaultEffort: supportedEfforts.find((level) => level === defaultEffort),
    },
  };
}

export function parseMetaModels(payload: unknown): CatalogFacts[] {
  const models = new Map<string, CatalogFacts>();
  for (const row of catalogEntriesFromPayload(payload)) {
    const facts = directFacts(row);
    if (!facts || models.has(facts.id)) continue;
    models.set(facts.id, supplement(facts, clientFacts(facts.id, row)));
  }
  return [...models.values()];
}

export function needsMetaDetails(facts: CatalogFacts): boolean {
  if (MEDIA_MODELS.test(facts.id)) return false;
  return !facts.contextTokens || !facts.maxOutputTokens ||
    (facts.reasoning?.supported !== false && facts.reasoning?.supportedEfforts === undefined);
}

export function enrichMetaModels(models: readonly CatalogFacts[], payload: unknown): CatalogFacts[] {
  const details = new Map<string, CatalogFacts>();
  for (const row of catalogEntriesFromPayload(payload)) {
    const id = asRecord(row)?.id;
    if (typeof id !== "string") continue;
    const facts = clientFacts(id, row);
    if (facts) details.set(id, facts);
  }
  return models.map((model) => supplement(model, details.get(model.id)));
}

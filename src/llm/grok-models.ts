import { asRecord, parseCatalogFacts, type CatalogFacts, type CatalogReasoningFacts } from "./catalog-facts.js";

const STANDARD_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
const PUBLISHED_MODELS: Readonly<Record<string, readonly [number, boolean, readonly string[], string?]>> = {
  "grok-4.7": [500_000, true, STANDARD_EFFORTS, "high"],
  "grok-4.6": [500_000, true, STANDARD_EFFORTS, "high"],
  "grok-4.5": [500_000, true, ["low", "medium", "high"], "high"],
  "grok-4.3": [1_000_000, true, ["none", ...STANDARD_EFFORTS], "low"],
  "grok-4.20-0309-reasoning": [1_000_000, true, []],
  "grok-4.20-0309-non-reasoning": [1_000_000, false, []],
  "grok-4.20-multi-agent-0309": [1_000_000, true, STANDARD_EFFORTS],
};

export function grokReasoningFacts(efforts: readonly string[], defaultEffort?: string, supported = efforts.length > 0): CatalogReasoningFacts {
  return {
    supported,
    supportedEfforts: efforts,
    ...(defaultEffort ? { defaultEffort, defaultEnabled: defaultEffort !== "none" } : {}),
    ...(supported ? { mandatory: !efforts.includes("none") } : {}),
  };
}

export function documentedGrokFacts(model: string): CatalogFacts | undefined {
  const metadata = PUBLISHED_MODELS[model];
  if (!metadata) return undefined;
  const [contextTokens, reasoning, efforts, defaultEffort] = metadata;
  return { id: model, contextTokens, vision: true, tools: true, reasoning: grokReasoningFacts(efforts, defaultEffort, reasoning) };
}

function grokStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return [...new Set(value.filter((item): item is string => typeof item === "string").map((item) => item.trim().toLowerCase()).filter(Boolean))];
}

function advertisedReasoning(row: Record<string, unknown>, published: CatalogFacts | undefined): CatalogReasoningFacts | undefined {
  const capabilities = asRecord(row.capabilities);
  const efforts = grokStringArray(capabilities?.reasoning_effort);
  if (!efforts) return published?.reasoning;
  const rawDefault = capabilities?.default_reasoning_effort;
  const defaultEffort = typeof rawDefault === "string" && efforts.includes(rawDefault) ? rawDefault : undefined;
  const supported = efforts.length > 0 || published?.reasoning?.supported === true;
  return grokReasoningFacts(efforts, defaultEffort, supported);
}

function parseLanguageModel(value: unknown, metadata: ReadonlyMap<string, Record<string, unknown>>): { facts: CatalogFacts; aliases: string[] } | undefined {
  const row = asRecord(value);
  if (typeof row?.id !== "string" || !/^[\w.-]+$/.test(row.id)) return undefined;
  const outputs = grokStringArray(row.output_modalities);
  if (outputs && !outputs.includes("text")) return undefined;
  const inputs = grokStringArray(row.input_modalities);
  if (inputs && !inputs.includes("text")) return undefined;
  const compatible = metadata.get(row.id);
  const merged: Record<string, unknown> = { ...compatible, ...row, capabilities: row.capabilities ?? compatible?.capabilities };
  const parsed = parseCatalogFacts(merged);
  const published = documentedGrokFacts(row.id);
  return {
    facts: {
      ...parsed,
      id: row.id,
      reasoning: advertisedReasoning(merged, published),
      vision: inputs ? inputs.includes("image") : parsed?.vision ?? published?.vision,
      tools: typeof row.supports_function_calling === "boolean" ? row.supports_function_calling : true,
    },
    aliases: (grokStringArray(merged.aliases) ?? []).filter((id) => /^[\w.-]+$/.test(id)),
  };
}

export function parseGrokCatalog(rows: readonly unknown[], compatible: readonly unknown[] = []): CatalogFacts[] {
  const metadata = new Map<string, Record<string, unknown>>();
  for (const value of compatible) {
    const row = asRecord(value);
    if (typeof row?.id === "string") metadata.set(row.id, row);
  }
  const entries = rows.flatMap((value) => parseLanguageModel(value, metadata) ?? []);
  const models = new Map(entries.map(({ facts }) => [facts.id, facts]));
  for (const { facts, aliases } of entries) {
    for (const id of aliases) {
      if (!models.has(id)) models.set(id, { ...facts, id, canonicalModel: facts.id });
    }
  }
  return [...models.values()];
}

export function parseGrokContextTable(markdown: string): ReadonlyMap<string, number> {
  const models = new Map<string, number>();
  const rows = /^\|\s*`?(grok-[\w.-]+)`?(?:\s+\([^|]*\))?\s*\|\s*([\d,.]+)\s*([kKmM])?\s*\|/gm;
  for (const [, id, size, unit] of markdown.matchAll(rows)) {
    const multiplier = unit?.toLowerCase() === "m" ? 1_000_000 : unit ? 1_000 : 1;
    const tokens = Number(size?.replace(/,/g, "")) * multiplier;
    if (id && Number.isSafeInteger(tokens) && tokens >= 1_024 && tokens <= 10_000_000) models.set(id, tokens);
  }
  return models;
}

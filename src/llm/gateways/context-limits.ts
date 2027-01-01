import type { CatalogFacts } from "../catalog-facts.js";

const MIN_DESCRIPTION_CONTEXT_TOKENS = 16_384;
const MAX_DESCRIPTION_CONTEXT_TOKENS = 100_000_000;

const QUANTITY = String.raw`(\d[\d,]*(?:\.\d+)?)`;
const SCALE = String.raw`(?:\s*[-–]?\s*(million|thousand|billion|[kKmMbB])(?![a-z]))?`;

const QUANTITY_BEFORE_CONTEXT = new RegExp(
  String.raw`(?:^|[^a-z0-9.,])${QUANTITY}${SCALE}(?:\s*[-–]\s*|\s+)(?:tokens?(?:\s+context\b)|context\b)`,
  "gi",
);
const CONTEXT_BEFORE_QUANTITY = new RegExp(
  String.raw`\bcontext(?:\s+(?:window|length|size|capacity))?\s*(?:of|up\s+to|is|:|supports?|offers?|provides?)\s+(?:up\s+to\s+)?${QUANTITY}${SCALE}\s*(tokens?\b)?`,
  "gi",
);

function scaleMultiplier(scale: string | undefined): number {
  switch (scale?.toLowerCase()) {
    case "k":
    case "thousand":
      return 1_000;
    case "m":
    case "million":
      return 1_000_000;
    case "b":
    case "billion":
      return 1_000_000_000;
    default:
      return 1;
  }
}

function boundedTokens(rawNumber: string | undefined, scale: string | undefined): number | undefined {
  if (!rawNumber) return undefined;
  const value = Math.floor(Number(rawNumber.replaceAll(",", "")) * scaleMultiplier(scale));
  if (!Number.isFinite(value)) return undefined;
  return value >= MIN_DESCRIPTION_CONTEXT_TOKENS && value <= MAX_DESCRIPTION_CONTEXT_TOKENS ? value : undefined;
}

export function contextTokensFromDescription(description: unknown): number | undefined {
  if (typeof description !== "string" || !description) return undefined;
  for (const match of description.matchAll(QUANTITY_BEFORE_CONTEXT)) {
    const tokens = boundedTokens(match[1], match[2]);
    if (tokens !== undefined) return tokens;
  }
  for (const match of description.matchAll(CONTEXT_BEFORE_QUANTITY)) {
    if (!match[2] && !match[3]) continue;
    const tokens = boundedTokens(match[1], match[2]);
    if (tokens !== undefined) return tokens;
  }
  return undefined;
}

export function withDescriptionContext(
  entry: Record<string, unknown>,
  facts: CatalogFacts,
): CatalogFacts {
  if (facts.contextTokens !== undefined) return facts;
  const contextTokens = contextTokensFromDescription(entry.description);
  if (contextTokens === undefined) return facts;
  return {
    ...facts,
    contextTokens,
    nominalContextTokens: facts.nominalContextTokens ?? contextTokens,
  };
}

export function mergeCatalogFacts(
  previous: CatalogFacts | undefined,
  next: CatalogFacts,
): CatalogFacts {
  if (!previous) return next;
  return {
    ...next,
    contextTokens: next.contextTokens ?? previous.contextTokens,
    nominalContextTokens: next.nominalContextTokens ?? previous.nominalContextTokens,
    maxOutputTokens: next.maxOutputTokens ?? previous.maxOutputTokens,
    reasoning: next.reasoning ?? previous.reasoning,
    tools: next.tools ?? previous.tools,
    vision: next.vision ?? previous.vision,
  };
}

export function inheritCanonicalLimits(models: readonly CatalogFacts[]): CatalogFacts[] {
  const byCanonical = new Map<string, CatalogFacts>();
  for (const model of models) {
    if (model.canonicalModel) continue;
    byCanonical.set(model.id.trim().toLowerCase(), model);
  }
  for (const model of models) {
    const key = (model.canonicalModel ?? model.id).trim().toLowerCase();
    byCanonical.set(key, mergeCatalogFacts(byCanonical.get(key), model));
  }
  return models.map((model) => {
    const canonical = byCanonical.get((model.canonicalModel ?? model.id).trim().toLowerCase());
    if (!canonical) return model;
    return {
      ...model,
      contextTokens: model.contextTokens ?? canonical.contextTokens,
      nominalContextTokens: model.nominalContextTokens ?? canonical.nominalContextTokens,
      maxOutputTokens: model.maxOutputTokens ?? canonical.maxOutputTokens,
    };
  });
}

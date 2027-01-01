import { asRecord, catalogEntriesFromPayload, type CatalogFacts } from "../catalog-facts.js";
import { NON_CHAT_MODEL_ID } from "../catalog-provider.js";
import { compatibleCatalogFacts } from "../wire/compatible-catalog.js";
import { parseGatewayWire } from "./routes.js";
import type { GatewayId } from "./registry.js";
import { inheritCanonicalLimits, mergeCatalogFacts, withDescriptionContext } from "./context-limits.js";

type Entry = Record<string, unknown>;

function strings(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  return input.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean);
}

function validId(id: unknown): id is string {
  return typeof id === "string" && /^[^\s\p{Cc}\p{Cf}]{1,512}$/u.test(id);
}

function nexusEntries(entry: Entry): Entry[] {
  const name = entry.name ?? entry.id;
  if (!validId(name)) return [];
  const router = entry.usage_identifier ?? entry.usageIdentifier;
  const bareRouter = validId(router) && !router.includes("/") ? router : undefined;
  const canonical = bareRouter ?? name.replace(/^accounts\/fireworks\/(?:models|routers)\//, "");
  const tags = strings(entry.use_cases ?? entry.useCases);
  if (tags.length && !tags.some((tag) => tag.toLowerCase() === "coding") && canonical !== "auto") return [];
  const aliases = strings(entry.aliases).filter((alias) => alias !== name);
  if (validId(router) && router.includes("/routers/")) aliases.push(router);
  const rows: Entry[] = [];
  const regionOnly = validId(router) && router.includes("/routers/") && router.endsWith("-us") && !router.endsWith(`/${canonical}`);
  if (!regionOnly) rows.push({ ...entry, id: canonical });
  for (const alias of aliases) {
    const short = alias.replace(/^accounts\/fireworks\/routers\//, "");
    if (validId(short) && short !== canonical) rows.push({ ...entry, id: short, canonical_id: canonical });
  }
  return rows;
}

function modelEntries(provider: GatewayId, payload: unknown): Entry[] {
  const entries: Entry[] = [];
  for (const raw of catalogEntriesFromPayload(payload)) {
    const entry = asRecord(raw);
    if (!entry) continue;
    if (provider !== "fireworks-nexus") {
      if (validId(entry.id)) entries.push(entry);
      continue;
    }
    entries.push(...nexusEntries(entry));
  }
  return entries;
}

function isTextModel(entry: Entry, id: string): boolean {
  if (entry.supports_chat === false || entry.supportsChat === false || entry.tool_calls_only === true) return false;
  const architecture = asRecord(entry.architecture);
  const outputs = strings(architecture?.output_modalities ?? entry.output_modalities ?? asRecord(entry.modalities)?.output);
  if (outputs.length && !outputs.includes("text")) return false;
  if (typeof entry.type === "string" && /^(?:embedding|image|audio|video|rerank|ocr|decision)/i.test(entry.type)) return false;
  if (NON_CHAT_MODEL_ID.test(id) || /(?:^|[/-])(?:ocr|decisions?|systemone|asr|stt)(?:[/-]|$)/i.test(id)) return false;
  return true;
}

function parseEntry(provider: GatewayId, entry: Entry): CatalogFacts | undefined {
  const facts = compatibleCatalogFacts(entry);
  if (!facts || !isTextModel(entry, facts.id)) return undefined;
  const endpoints = entry.supported_endpoints ?? entry.supported_apis ?? facts.apis;
  const apis = Array.isArray(endpoints) ? strings(endpoints) : undefined;
  const wires = apis?.map(parseGatewayWire).filter((wire) => wire && (provider !== "tarka" || wire !== "anthropic-messages"));
  if (wires && !wires.length) return undefined;
  const preferred = typeof entry.recommended_api === "string" ? parseGatewayWire(entry.recommended_api) : undefined;
  const parameters = facts.acceptedParameters;
  const tools = facts.tools ?? (parameters && parameters.includes("tools"));
  if (provider === "openkodo" && tools === false && !facts.maxOutputTokens && !facts.reasoning?.supported) return undefined;
  return withDescriptionContext(entry, {
    ...facts,
    apis,
    wireApi: preferred ?? (wires?.length === 1 ? wires[0] : undefined),
    tools,
  });
}

export function parseGatewayModels(provider: GatewayId, payload: unknown): CatalogFacts[] {
  const result = new Map<string, CatalogFacts>();
  for (const entry of modelEntries(provider, payload)) {
    const facts = parseEntry(provider, entry);
    if (facts) result.set(facts.id, mergeCatalogFacts(result.get(facts.id), facts));
  }
  return inheritCanonicalLimits([...result.values()]);
}

export function enrichRouterPlus(models: readonly CatalogFacts[], payload: unknown): CatalogFacts[] {
  const details = new Map(parseGatewayModels("routerplus", payload).map((facts) => [facts.id, facts]));
  return models.map((model) => {
    const extra = details.get(model.id);
    if (!extra) return model;
    return {
      ...model,
      contextTokens: model.contextTokens ?? extra.contextTokens,
      maxOutputTokens: model.maxOutputTokens ?? extra.maxOutputTokens,
      reasoning: model.reasoning ?? extra.reasoning,
    };
  });
}

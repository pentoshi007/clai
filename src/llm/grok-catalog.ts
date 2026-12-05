import { createHash } from "node:crypto";
import { registerKnownSecret } from "../security/known-secrets.js";
import { withModelCatalogFacts } from "./catalog-context.js";
import { asRecord, type CatalogFacts } from "./catalog-facts.js";
import { registerModelCatalog } from "./capabilities.js";
import { documentedGrokFacts, parseGrokCatalog, parseGrokContextTable } from "./grok-models.js";
import { ProviderError, readJson } from "./http.js";
import { modelListCache, onModelListInvalidated } from "./model-list-cache.js";
import { normalizeEndpointUrl, type ProviderAuth } from "./provider.js";
import { currentIsolatedSessionAffinity } from "./session-affinity.js";
import { readBodyCapped } from "./wire/response-errors.js";

export const GROK_BASE_URL = "https://api.x.ai/v1";
const MODEL_DOCS = "https://docs.grok.com/developers/models.md";
const CATALOG_TIMEOUT_MS = 5_000;
const OFFICIAL_HOSTS = new Set(["api.x.ai", "us.api.x.ai", "eu.api.x.ai"]);

type GrokCatalog = { readonly models: readonly CatalogFacts[] };
const cache = modelListCache<GrokCatalog>("grok");
const pending = new Map<string, Promise<GrokCatalog>>();
const contextCache = modelListCache<ReadonlyMap<string, number>>("grok");
let contextPending: Promise<ReadonlyMap<string, number>> | undefined;
onModelListInvalidated("grok", () => {
  pending.clear();
  contextPending = undefined;
});

export function grokConnection(auth: ProviderAuth): { apiKey: string; baseUrl: string } {
  const apiKey = auth.apiKey?.trim();
  if (!apiKey) throw new ProviderError("Grok requires an API key. Set XAI_API_KEY or run `clai set grok`.", 401);
  registerKnownSecret(apiKey);
  const url = auth.baseUrl ?? process.env.XAI_BASE_URL ?? "";
  return { apiKey, baseUrl: normalizeEndpointUrl(url.replace(/\/language-models\/?$/i, "")) || GROK_BASE_URL };
}

type GrokConnection = ReturnType<typeof grokConnection>;

function catalogKey({ baseUrl, apiKey }: GrokConnection): string {
  return createHash("sha256").update(JSON.stringify([baseUrl, apiKey])).digest("hex");
}

async function catalogRows(connection: GrokConnection, path: "models" | "language-models"): Promise<readonly unknown[]> {
  const signal = AbortSignal.timeout(CATALOG_TIMEOUT_MS);
  const response = await fetch(`${connection.baseUrl}/${path}`, {
    headers: { authorization: `Bearer ${connection.apiKey}`, accept: "application/json" },
    redirect: "error",
    signal,
  });
  const payload = asRecord(await readJson<unknown>(response, signal));
  const rows: unknown = path === "language-models" ? payload?.models : payload?.data;
  if (!Array.isArray(rows)) throw new ProviderError(`Grok returned an invalid ${path} catalog.`);
  return rows;
}

async function fetchDocumentedContexts(): Promise<ReadonlyMap<string, number>> {
  const signal = AbortSignal.timeout(CATALOG_TIMEOUT_MS);
  const response = await fetch(MODEL_DOCS, { headers: { accept: "text/markdown" }, redirect: "error", signal });
  if (!response.ok) return new Map();
  return parseGrokContextTable(await readBodyCapped(response, 128 * 1024, signal));
}

function documentedContexts(): Promise<ReadonlyMap<string, number>> {
  const fresh = contextCache.fresh();
  if (fresh) return Promise.resolve(fresh);
  if (contextPending) return contextPending;
  const task = fetchDocumentedContexts().catch(() => new Map<string, number>()).then((contexts) => {
    if (contextPending === task) contextCache.store(contexts);
    return contexts;
  }).finally(() => {
    if (contextPending === task) contextPending = undefined;
  });
  contextPending = task;
  return task;
}

async function withContextLimits(baseUrl: string, models: readonly CatalogFacts[]): Promise<readonly CatalogFacts[]> {
  if (models.every(({ contextTokens }) => contextTokens !== undefined)) return models;
  const published = OFFICIAL_HOSTS.has(new URL(baseUrl).hostname) ? await documentedContexts() : undefined;
  return models.map((facts) => {
    if (facts.contextTokens !== undefined) return facts;
    const id = facts.canonicalModel ?? facts.id;
    const contextTokens = published?.get(id) ?? documentedGrokFacts(id)?.contextTokens;
    return contextTokens === undefined ? facts : { ...facts, contextTokens };
  });
}

async function fetchCatalog(connection: GrokConnection): Promise<readonly CatalogFacts[]> {
  const [language, compatible] = await Promise.allSettled([
    catalogRows(connection, "language-models"),
    catalogRows(connection, "models"),
  ]);
  if (language.status === "fulfilled") {
    const metadata = compatible.status === "fulfilled" ? compatible.value : [];
    return withContextLimits(connection.baseUrl, parseGrokCatalog(language.value, metadata));
  }
  const error: unknown = language.reason;
  if (!(error instanceof ProviderError) || ![404, 405].includes(error.status ?? 0)) throw error;
  if (compatible.status === "rejected") throw compatible.reason;
  return withContextLimits(connection.baseUrl, parseGrokCatalog(compatible.value.filter(isCompatibleLanguageModel)));
}

function isCompatibleLanguageModel(value: unknown): boolean {
  const row = asRecord(value);
  return Boolean(row && (typeof row.completion_text_token_price === "number" || documentedGrokFacts(String(row.id))));
}

function loadCatalog(connection: GrokConnection, key: string): Promise<GrokCatalog> {
  const fresh = cache.fresh(key);
  if (fresh) return Promise.resolve(fresh);
  const existing = pending.get(key);
  if (existing) return existing;
  const task = fetchCatalog(connection).then((models) => {
    const catalog = { models };
    if (pending.get(key) === task) cache.store(catalog, key);
    return catalog;
  }).finally(() => {
    if (pending.get(key) === task) pending.delete(key);
  });
  pending.set(key, task);
  return task;
}

function publishCatalog({ models }: GrokCatalog): void {
  registerModelCatalog("grok", models.map((facts) => ({ id: facts.id, facts, vision: facts.vision })));
}

export async function listGrokModels(auth: ProviderAuth): Promise<string[]> {
  const connection = grokConnection(auth);
  const key = catalogKey(connection);
  const catalog = await loadCatalog(connection, key);
  if (cache.fresh(key) === catalog) publishCatalog(catalog);
  return catalog.models.map(({ id }) => id);
}

function waitForCatalog(work: Promise<GrokCatalog>, signal?: AbortSignal): Promise<GrokCatalog> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}

export async function withGrokModelMetadata<T>(_model: string, auth: ProviderAuth, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  const connection = grokConnection(auth);
  const key = catalogKey(connection);
  const catalog = await waitForCatalog(loadCatalog(connection, key), signal).catch(() => undefined);
  signal?.throwIfAborted();
  const entries = catalog?.models.map((facts) => ({ id: facts.id, facts })) ?? [];
  const result = await withModelCatalogFacts("grok", entries, run, key);
  if (catalog && !currentIsolatedSessionAffinity() && cache.fresh(key) === catalog) publishCatalog(catalog);
  return result;
}

import { createHash } from "node:crypto";
import { registerKnownSecret } from "../security/known-secrets.js";
import { withModelCatalogFacts } from "./catalog-context.js";
import type { CatalogFacts } from "./catalog-facts.js";
import { registerModelCatalog } from "./capabilities.js";
import { ProviderError, readJson } from "./http.js";
import { modelListCache, onModelListInvalidated } from "./model-list-cache.js";
import { normalizeEndpointUrl, type ProviderAuth } from "./provider.js";
import { currentIsolatedSessionAffinity } from "./session-affinity.js";
import { parseSubqCatalogEntry } from "./subq-models.js";

export const SUBQ_BASE_URL = "https://api.subq.ai/v1";
const CATALOG_TIMEOUT_MS = 5_000;

type SubqCatalog = ReadonlyMap<string, CatalogFacts>;
const catalogs = modelListCache<SubqCatalog>("subq");
const pendingCatalogs = new Map<string, Promise<SubqCatalog>>();
onModelListInvalidated("subq", () => pendingCatalogs.clear());

export interface SubqConnection {
  baseUrl: string;
  apiKey: string;
}

export function subqConnection(auth: ProviderAuth): SubqConnection {
  const apiKey = auth.apiKey?.trim();
  if (!apiKey) throw new ProviderError("SubQ requires an API key. Set SUBQ_API_KEY or run `clai set subq <key>`.", 401);
  registerKnownSecret(apiKey);
  return { baseUrl: normalizeEndpointUrl(auth.baseUrl ?? process.env.SUBQ_BASE_URL ?? "") || SUBQ_BASE_URL, apiKey };
}

function catalogKey(connection: SubqConnection): string {
  return createHash("sha256").update(JSON.stringify([connection.baseUrl, connection.apiKey])).digest("hex");
}

async function fetchCatalog(connection: SubqConnection): Promise<SubqCatalog> {
  const signal = AbortSignal.timeout(CATALOG_TIMEOUT_MS);
  const response = await fetch(`${connection.baseUrl}/models`, {
    headers: { authorization: `Bearer ${connection.apiKey}`, accept: "application/json" },
    redirect: "error",
    signal,
  });
  const payload = await readJson<{ data?: unknown } | null>(response, signal);
  if (!Array.isArray(payload?.data)) throw new ProviderError("SubQ returned an invalid model catalog.");
  const models = new Map<string, CatalogFacts>();
  for (const entry of payload.data) {
    const facts = parseSubqCatalogEntry(entry);
    if (facts) models.set(facts.id, facts);
  }
  return models;
}

function loadCatalog(connection: SubqConnection, key: string): Promise<SubqCatalog> {
  const fresh = catalogs.fresh(key);
  if (fresh) return Promise.resolve(fresh);
  const pending = pendingCatalogs.get(key);
  if (pending) return pending;
  const task = fetchCatalog(connection).then((models) => {
    if (pendingCatalogs.get(key) === task) catalogs.store(models, key);
    return models;
  }).finally(() => {
    if (pendingCatalogs.get(key) === task) pendingCatalogs.delete(key);
  });
  pendingCatalogs.set(key, task);
  return task;
}

function publishCatalog(models: SubqCatalog): void {
  registerModelCatalog("subq", [...models.values()].map((facts) => ({ id: facts.id, facts, vision: facts.vision })));
}

export async function listSubqModels(auth: ProviderAuth): Promise<string[]> {
  const connection = subqConnection(auth);
  const key = catalogKey(connection);
  const models = await loadCatalog(connection, key);
  if (catalogs.fresh(key) === models) publishCatalog(models);
  return [...models.keys()];
}

function awaitCatalog(work: Promise<SubqCatalog>, signal: AbortSignal | undefined): Promise<SubqCatalog> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const abort = (): void => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}

export async function withSubqModelMetadata<T>(model: string, auth: ProviderAuth, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  const connection = subqConnection(auth);
  const key = catalogKey(connection);
  const models = await awaitCatalog(loadCatalog(connection, key), signal).catch(() => catalogs.stale(key));
  signal?.throwIfAborted();
  const facts = models?.get(model);
  const result = await withModelCatalogFacts("subq", facts ? [{ id: model, facts }] : [], run, key);
  if (models && !currentIsolatedSessionAffinity() && catalogs.fresh(key) === models) publishCatalog(models);
  return result;
}

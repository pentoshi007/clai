import { createHash } from "node:crypto";
import { registerKnownSecret } from "../../security/known-secrets.js";
import { registerModelCatalog, registerModelCatalogFacts } from "../capabilities.js";
import { scopedCatalogRouteKey, withModelCatalogFacts } from "../catalog-context.js";
import { asRecord, catalogEntriesFromPayload, type CatalogFacts } from "../catalog-facts.js";
import { ProviderError, readJson } from "../http.js";
import { modelListCache, onModelListInvalidated } from "../model-list-cache.js";
import { normalizeEndpointUrl, type ProviderAuth } from "../provider.js";
import { currentIsolatedSessionAffinity } from "../session-affinity.js";
import { enrichRouterPlus, parseGatewayModels } from "./models.js";
import { CATALOG_DEFAULT, gateways, type GatewayId } from "./registry.js";

const NEXUS_CATALOG = "https://api.fireworks.ai/v1/serverless/models?use_cases=coding";
const ROUTERPLUS_LIMITS = "https://app.routerplus.com/api/models.json";

export interface Connection {
  readonly baseUrl: string;
  readonly apiKey: string;
}

export function connectionFor(id: GatewayId, auth: ProviderAuth, listing = false): Connection {
  const gateway = gateways[id];
  const apiKey = auth.apiKey?.trim() ?? "";
  if (!apiKey && !(listing && gateway.publicModels)) {
    throw new ProviderError(`${gateway.displayName} requires a key. Run clai set ${id} <key> or set ${gateway.envVar}.`, 401);
  }
  if (apiKey) registerKnownSecret(apiKey);
  return { apiKey, baseUrl: normalizeEndpointUrl(auth.baseUrl ?? "") || gateway.baseUrl };
}

function cacheKey({ baseUrl, apiKey }: Connection): string {
  return createHash("sha256").update(JSON.stringify([baseUrl, apiKey])).digest("hex");
}

async function getJson(url: string, apiKey?: string): Promise<unknown> {
  const signal = AbortSignal.timeout(10_000);
  const response = await fetch(url, {
    headers: { accept: "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
    redirect: "error",
    signal,
  });
  return readJson<unknown>(response, signal);
}

async function catalogPages(id: GatewayId, url: string, apiKey: string): Promise<unknown[]> {
  const rows: unknown[] = [];
  const seen = new Set<string>();
  const page = new URL(url);
  for (;;) {
    const payload = await getJson(page.href, apiKey);
    const body = asRecord(payload);
    if (![payload, body?.data, body?.models].some(Array.isArray)) {
      throw new ProviderError(`${gateways[id].displayName} returned an invalid model catalog.`);
    }
    rows.push(...catalogEntriesFromPayload(payload));
    const next = body?.nextPageToken ?? body?.next_page_token;
    if (id !== "fireworks-nexus" || !next) return rows;
    if (typeof next !== "string" || seen.has(next) || seen.size >= 100) {
      throw new ProviderError("Fireworks/Nexus returned invalid model pagination.");
    }
    seen.add(next);
    page.searchParams.set("pageToken", next);
  }
}

async function fetchModels(id: GatewayId, connection: Connection): Promise<CatalogFacts[]> {
  const { baseUrl, apiKey } = connection;
  const official = baseUrl === gateways[id].baseUrl;
  const url = official && id === "fireworks-nexus" ? NEXUS_CATALOG : `${baseUrl}/models`;
  const models = parseGatewayModels(id, await catalogPages(id, url, apiKey));
  if (id === "routerplus" && official && models.some((model) => !model.contextTokens || !model.maxOutputTokens)) {
    const limits = await getJson(ROUTERPLUS_LIMITS).catch(() => undefined);
    if (limits) return enrichRouterPlus(models, limits);
  }
  return models;
}

function defaultSelection(models: readonly CatalogFacts[]): CatalogFacts | undefined {
  return models.find((model) => model.tools !== false) ?? models[0];
}

function publish(id: GatewayId, models: readonly CatalogFacts[]): void {
  registerModelCatalog(id, models.map((facts) => ({ id: facts.id, facts, vision: facts.vision })));
  const selected = defaultSelection(models);
  if (selected && id !== "fireworks-nexus") {
    registerModelCatalogFacts(id, { ...selected, id: CATALOG_DEFAULT, canonicalModel: selected.id });
  }
}

function cancellable<T>(task: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return task;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void task.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}

export function createGatewayCatalog(id: GatewayId) {
  const cache = modelListCache<CatalogFacts[]>(id);
  const pending = new Map<string, Promise<CatalogFacts[]>>();
  let revision = 0;
  onModelListInvalidated(id, () => {
    pending.clear();
    revision++;
  });

  function load(connection: Connection, key: string): Promise<CatalogFacts[]> {
    const cached = cache.fresh(key);
    if (cached) return Promise.resolve(cached);
    const existing = pending.get(key);
    if (existing) return existing;
    const task = fetchModels(id, connection).then((models) => {
      if (pending.get(key) === task) cache.store(models, key);
      return models;
    }).finally(() => {
      if (pending.get(key) === task) pending.delete(key);
    });
    pending.set(key, task);
    return task;
  }

  async function listModels(auth: ProviderAuth): Promise<string[]> {
    const connection = connectionFor(id, auth, true);
    const key = cacheKey(connection);
    const version = ++revision;
    const models = await load(connection, key);
    if (version === revision) publish(id, models);
    return models.map((model) => model.id);
  }

  async function withModelMetadata<T>(
    model: string,
    auth: ProviderAuth,
    signal: AbortSignal | undefined,
    run: (resolvedModel?: string) => Promise<T>,
  ): Promise<T> {
    signal?.throwIfAborted();
    const connection = connectionFor(id, auth);
    const key = cacheKey(connection);
    if (scopedCatalogRouteKey(id) === key) return run(model);
    const isolated = currentIsolatedSessionAffinity();
    const version = isolated ? revision : ++revision;
    const models = await cancellable(load(connection, key), signal).catch((error: unknown) => {
      if (error instanceof ProviderError && (error.status === 401 || error.status === 403)) throw error;
      if (model === CATALOG_DEFAULT) throw error;
      return cache.stale(key) ?? [];
    });
    signal?.throwIfAborted();
    const resolved = model === CATALOG_DEFAULT ? defaultSelection(models)?.id : model;
    if (!resolved) throw new ProviderError(`No chat models returned by ${gateways[id].displayName}. Select a model with /model <id>.`);
    const scoped = models.map((facts) => ({ id: facts.id, facts }));
    const result = await withModelCatalogFacts(id, scoped, () => run(resolved), key);
    if (!isolated && version === revision && cache.fresh(key) === models) publish(id, models);
    return result;
  }

  return { listModels, withModelMetadata };
}

import { createHash } from "node:crypto";
import type { ProviderId } from "../types.js";
import { registerKnownSecret } from "../security/known-secrets.js";
import { registerModelCatalog, type CatalogModel } from "./capabilities.js";
import { catalogEntriesFromPayload } from "./catalog-facts.js";
import { scopedCatalogRouteKey, withModelCatalogFacts } from "./catalog-context.js";
import type { CustomProviderDef } from "./custom-providers.js";
import { withCustomDefinition } from "./custom-profile-resolver.js";
import { resolveCustomHeaders } from "./custom-provider-profile.js";
import { readJson } from "./http.js";
import { modelListCache, onModelListInvalidated } from "./model-list-cache.js";
import { normalizeEndpointUrl, type ProviderAuth } from "./provider.js";
import { fetchAnthropicModelEntries } from "./wire/anthropic-model-catalog.js";
import { compatibleCatalogFacts } from "./wire/compatible-catalog.js";

export interface CustomConnection {
  baseUrl: string;
  apiKey: string;
  headers: Record<string, string>;
  key: string;
}

export function customConnection(def: CustomProviderDef, auth: ProviderAuth, listing = false): CustomConnection {
  const baseUrl = normalizeEndpointUrl(auth.baseUrl ?? "") || def.baseUrl;
  const type = def.profile?.authType;
  const keyless = type === "none-keyless" || type === "custom-headers";
  const apiKey = keyless ? "" : auth.apiKey?.trim() ?? "";
  if (!apiKey && !keyless && !listing) throw new Error(`${def.displayName} API key is required`);
  if (apiKey) registerKnownSecret(apiKey);
  const headers = new Headers();
  const messages = def.api === "anthropic-messages";
  if (messages) headers.set("anthropic-version", "2023-06-01");
  if (apiKey) {
    if (messages && type !== "bearer") headers.set("x-api-key", apiKey);
    else headers.set("authorization", `Bearer ${apiKey}`);
  }
  for (const [name, value] of Object.entries(resolveCustomHeaders(def.profile?.headers) ?? {})) {
    headers.set(name, value);
    if (/auth|key|token|secret/i.test(name)) registerKnownSecret(value);
  }
  const resolved = Object.fromEntries(headers);
  const key = createHash("sha256").update(JSON.stringify([def.api, baseUrl, resolved])).digest("hex");
  return { baseUrl, apiKey, headers: resolved, key };
}

function createState(id: string) {
  const cache = modelListCache<CatalogModel[]>(id, { detached: true });
  const pending = new Map<string, Promise<CatalogModel[]>>();
  return {
    cache, pending, revision: 0, discovered: false,
    clear() {
      cache.clear();
      pending.clear();
      this.revision++;
      this.discovered = false;
    },
  };
}

const caches = new Map<string, ReturnType<typeof createState>>();

function cacheFor(id: string, detached: boolean) {
  if (detached) return createState(id);
  const existing = caches.get(id);
  if (existing) return existing;
  const state = createState(id);
  caches.set(id, state);
  onModelListInvalidated(id, () => state.clear());
  return state;
}

export function clearCustomCatalog(id?: string): void {
  if (id) caches.get(id)?.clear();
  else for (const cache of caches.values()) cache.clear();
}

async function fetchCatalog(def: CustomProviderDef, connection: CustomConnection, signal = AbortSignal.timeout(15_000)): Promise<CatalogModel[]> {
  const { baseUrl, headers } = connection;
  const entries = def.api === "anthropic-messages"
    ? await fetchAnthropicModelEntries(baseUrl, headers, signal, "error")
    : catalogEntriesFromPayload(await readJson<unknown>(await fetch(`${baseUrl}/models`, { headers, signal, redirect: "error" }), signal));
  const models = new Map<string, CatalogModel>();
  for (const entry of entries) {
    const facts = compatibleCatalogFacts(entry);
    if (!facts || /[\p{Cc}\p{Cf}]/u.test(facts.id)) continue;
    const supported = facts.reasoning?.supportedEfforts;
    models.set(facts.id, {
      id: facts.id, facts, vision: facts.vision, reasoning: facts.reasoning?.supported,
      reasoningEfforts: Array.isArray(supported) ? supported : undefined,
    });
  }
  return [...models.values()];
}

export function createCustomCatalog(def: CustomProviderDef, detached: boolean) {
  const state = cacheFor(def.id, detached);
  const provider = def.id as ProviderId;

  function load(connection: CustomConnection, signal?: AbortSignal, refresh = false) {
    const { cache, pending } = state;
    const key = connection.key;
    if (!refresh) {
      const cached = cache.fresh(key);
      if (cached) return Promise.resolve(cached);
      const current = pending.get(key);
      if (current) return current;
    }
    const task = fetchCatalog(def, connection, signal).then((models) => {
      if (pending.get(key) === task) cache.store(models, key);
      return models;
    }).finally(() => {
      if (pending.get(key) === task) pending.delete(key);
    });
    pending.set(key, task);
    return task;
  }

  async function listModels(auth: ProviderAuth, ping = false): Promise<string[]> {
    const connection = customConnection(def, auth, !ping);
    const version = ++state.revision;
    const models = await load(connection, undefined, ping);
    if (!detached && version === state.revision) {
      state.discovered = models.length > 0;
      withCustomDefinition(def, () => registerModelCatalog(provider, models));
    }
    return models.map((model) => model.id).sort();
  }

  function scoped<T>(connection: CustomConnection, run: () => T): T {
    if (scopedCatalogRouteKey(provider) === connection.key) return run();
    const models = state.cache.stale(connection.key) ?? [];
    return withCustomDefinition(def, () => withModelCatalogFacts(provider, models, run, connection.key));
  }

  async function withModelMetadata<T>(model: string, auth: ProviderAuth, signal: AbortSignal | undefined, run: (model: string) => Promise<T>) {
    signal?.throwIfAborted();
    const connection = customConnection(def, auth, detached);
    if (def.api && state.discovered && !state.cache.stale(connection.key) && !state.pending.has(connection.key)) {
      const limit = AbortSignal.timeout(1_500);
      await load(connection, signal ? AbortSignal.any([signal, limit]) : limit).catch(() => undefined);
      signal?.throwIfAborted();
    }
    return scoped(connection, () => run(model));
  }

  return { listModels, scoped, withModelMetadata };
}

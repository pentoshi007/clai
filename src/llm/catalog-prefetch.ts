import type { ProviderId } from "../types.js";
import { listProviderModels } from "./model-discovery.js";
import { customDefinitionFor, usesLiveCatalog } from "./custom-profile-resolver.js";
import { MODEL_LIST_TTL_MS } from "./model-list-cache.js";

const CATALOG_PREFETCH_TTL_MS = 30 * 60 * 1000;
const CATALOG_PREFETCH_FAILURE_RETRY_MS = 60 * 1000;

const nextPrefetchAt = new Map<string, number>();
const inFlight = new Map<string, Promise<void>>();

function isDue(provider: ProviderId, now: number): boolean {
  const next = nextPrefetchAt.get(provider);
  return next === undefined || now >= next;
}

export function prefetchProviderCatalog(
  provider: ProviderId | undefined,
  options?: { now?: number; beforeTurn?: boolean; signal?: AbortSignal } | undefined,
): Promise<void> {
  if (!provider) return Promise.resolve();
  const task = prefetch(provider, options?.now ?? Date.now());
  if (!options?.beforeTurn) return task;
  const { signal } = options;
  const bounded = customDefinitionFor(provider)?.api !== undefined;
  if (!bounded && !signal) return task;
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = bounded ? setTimeout(finish, 1_500) : undefined;
    if (signal?.aborted) return finish();
    signal?.addEventListener("abort", finish, { once: true });
    void task.then(finish);
  });
}

function prefetch(provider: ProviderId, now: number): Promise<void> {
  const pending = inFlight.get(provider);
  if (pending) return pending;
  if (!isDue(provider, now)) return Promise.resolve();
  nextPrefetchAt.set(provider, now + (usesLiveCatalog(provider) ? MODEL_LIST_TTL_MS : CATALOG_PREFETCH_TTL_MS));
  const task = listProviderModels(provider)
    .catch(() => {
      nextPrefetchAt.set(provider, now + CATALOG_PREFETCH_FAILURE_RETRY_MS);
    })
    .then(() => {
      inFlight.delete(provider);
    });
  inFlight.set(provider, task);
  return task;
}

export function resetCatalogPrefetchState(): void {
  nextPrefetchAt.clear();
  inFlight.clear();
}

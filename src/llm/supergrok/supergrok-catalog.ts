import { createHash } from "node:crypto";
import { withModelCatalogFacts } from "../catalog-context.js";
import type { CatalogFacts } from "../catalog-facts.js";
import { registerModelCatalog, registerModelCatalogLimits } from "../capabilities.js";
import { ProviderError, readJson } from "../http.js";
import { modelListCache, onModelListInvalidated } from "../model-list-cache.js";
import type { ProviderAuth } from "../provider.js";
import { currentIsolatedSessionAffinity } from "../session-affinity.js";
import { parseSupergrokCredential } from "./supergrok-credential.js";
import { rememberSupergrokDefaultModel } from "./supergrok-default.js";
import { mergeSupergrokCatalogs, parseSupergrokCatalog } from "./supergrok-models.js";
import { withSupergrokCredential } from "./supergrok-session.js";
import { SUPERGROK_BASE_URL, supergrokRequestHeaders } from "./supergrok-transport.js";

const CATALOG_TIMEOUT_MS = 10_000;

interface SupergrokCatalog {
  readonly models: readonly CatalogFacts[];
}

const cache = modelListCache<SupergrokCatalog>("supergrok");
const pending = new Map<string, Promise<SupergrokCatalog>>();
onModelListInvalidated("supergrok", () => pending.clear());

function catalogKey(auth: ProviderAuth): string {
  const credential = parseSupergrokCredential(auth.apiKey);
  return createHash("sha256").update(credential.accountId ?? credential.accessToken).digest("hex");
}

async function fetchModels(accessToken: string, path: "models-v2" | "models"): Promise<CatalogFacts[]> {
  const signal = AbortSignal.timeout(CATALOG_TIMEOUT_MS);
  const response = await fetch(`${SUPERGROK_BASE_URL}/${path}`, {
    headers: supergrokRequestHeaders(accessToken),
    redirect: "error",
    signal,
  });
  return parseSupergrokCatalog(await readJson<unknown>(response, signal));
}

async function fetchCatalog(auth: ProviderAuth): Promise<SupergrokCatalog> {
  return withSupergrokCredential(auth, async ({ accessToken }) => {
    const [detailed, compatible] = await Promise.allSettled([
      fetchModels(accessToken, "models-v2"),
      fetchModels(accessToken, "models"),
    ]);
    if (detailed.status === "rejected" && compatible.status === "rejected") throw detailed.reason;
    const models = mergeSupergrokCatalogs(
      detailed.status === "fulfilled" ? detailed.value : [],
      compatible.status === "fulfilled" ? compatible.value : [],
    );
    if (models.length === 0) throw new ProviderError("Grok returned no models for this subscription.");
    return { models };
  });
}

function loadCatalog(auth: ProviderAuth, key: string): Promise<SupergrokCatalog> {
  const fresh = cache.fresh(key);
  if (fresh) return Promise.resolve(fresh);
  const existing = pending.get(key);
  if (existing) return existing;
  const task = fetchCatalog(auth).then((catalog) => {
    if (pending.get(key) === task) cache.store(catalog, key);
    return catalog;
  }).finally(() => {
    if (pending.get(key) === task) pending.delete(key);
  });
  pending.set(key, task);
  return task;
}

function publishCatalog({ models }: SupergrokCatalog): void {
  rememberSupergrokDefaultModel(models.map(({ id }) => id));
  registerModelCatalog("supergrok", models.map((facts) => ({ id: facts.id, facts, vision: facts.vision })));
  registerModelCatalogLimits("supergrok", models);
}

export async function listSupergrokModels(auth: ProviderAuth): Promise<string[]> {
  const catalog = await loadCatalog(auth, catalogKey(auth));
  publishCatalog(catalog);
  return catalog.models.map(({ id }) => id);
}

function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}

export async function withSupergrokModelMetadata<T>(
  _model: string,
  auth: ProviderAuth,
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  const key = catalogKey(auth);
  const catalog = await abortable(loadCatalog(auth, key), signal).catch(() => cache.stale(key));
  signal?.throwIfAborted();
  if (!catalog) return run();
  const result = await withModelCatalogFacts("supergrok", catalog.models.map((facts) => ({ id: facts.id, facts })), run, key);
  if (!currentIsolatedSessionAffinity()) publishCatalog(catalog);
  return result;
}

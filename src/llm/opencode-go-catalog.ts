import { createHash, randomBytes } from "node:crypto";
import { VERSION } from "../version.generated.js";
import type { RequestFingerprintSerializerId } from "../types.js";
import { registerKnownSecret } from "../security/known-secrets.js";
import { withModelCatalogFacts } from "./catalog-context.js";
import {
  asRecord,
  parseCatalogFacts,
  type CatalogFacts,
} from "./catalog-facts.js";
import { modelCatalogFacts, registerModelCatalog } from "./capabilities.js";
import { unrecordedTransportStorage } from "./generation-context.js";
import { ProviderError } from "./http.js";
import { modelListCache, onModelListInvalidated } from "./model-list-cache.js";
import type { ProviderAuth } from "./provider.js";
import { currentIsolatedSessionAffinity, currentSessionAffinity } from "./session-affinity.js";
import { readBodyCapped } from "./wire/response-errors.js";

export const OPENCODE_GO_ROOT = "https://opencode.ai/inference/go";
export const OPENCODE_GO_OPENAI_BASE = `${OPENCODE_GO_ROOT}/openai/v1`;
export const OPENCODE_GO_ANTHROPIC_BASE = `${OPENCODE_GO_ROOT}/anthropic/v1`;
export const OPENCODE_GO_GOOGLE_BASE = `${OPENCODE_GO_ROOT}/google/v1beta`;
export const OPENCODE_GO_ENV = "OPENCODE_API_KEY";
export const OPENCODE_GO_BASE_URL_ENV = "OPENCODE_GO_BASE_URL";

const CATALOG_TIMEOUT_MS = 10_000;
const MAX_CATALOG_BYTES = 16 * 1024 * 1024;
const NON_CHAT_MODEL_ID =
  /embed|(?:^|[-/])image|imagen|dall-e|(?:^|[-/])tts(?:[-/]|$)|whisper|transcribe|moderation|rerank|(?:^|[-/])video(?:[-/]|$)|decision|systemone/i;

export interface OpenCodeGoConnection {
  readonly root: string;
  readonly apiKey: string;
}

export interface OpenCodeGoCatalog {
  readonly models: readonly CatalogFacts[];
  readonly ids: readonly string[];
}

const cache = modelListCache<OpenCodeGoCatalog>("opencode-go");
const pending = new Map<string, Promise<OpenCodeGoCatalog>>();
let fallbackSession: string | undefined;

onModelListInvalidated("opencode-go", () => pending.clear());

function normalizeGoRoot(raw: string): string {
  const clean = raw.trim().replace(/\/+$/, "");
  if (!clean) return "";
  return clean.replace(/\/(?:openai|anthropic)\/v1$|\/google\/v1beta$|\/v1$/i, "");
}

export function opencodeGoConnection(auth: ProviderAuth): OpenCodeGoConnection {
  const apiKey = auth.apiKey?.trim();
  if (!apiKey) {
    throw new ProviderError(
      "OpenCode Go requires an API key. Set OPENCODE_API_KEY or run `clai set opencode-go <key>`.",
      401,
    );
  }
  registerKnownSecret(apiKey);
  const raw = process.env[OPENCODE_GO_BASE_URL_ENV]?.trim() || auth.baseUrl || "";
  const root = normalizeGoRoot(raw) || OPENCODE_GO_ROOT;
  return { root, apiKey };
}

function deriveApiBase(root: string, wireApi: RequestFingerprintSerializerId): string {
  switch (wireApi) {
    case "anthropic-messages":
      return `${root}/anthropic/v1`;
    case "gemini-generate-content":
      return `${root}/google/v1beta`;
    default:
      return `${root}/openai/v1`;
  }
}

export function opencodeGoApiBase(
  connection: OpenCodeGoConnection,
  wireApi: RequestFingerprintSerializerId,
  facts?: CatalogFacts | undefined,
): string {
  const advertised = facts?.apiBaseUrl;
  const fallback = deriveApiBase(connection.root, wireApi);
  if (connection.root !== OPENCODE_GO_ROOT || !advertised || !URL.canParse(advertised)) return fallback;
  const url = new URL(advertised);
  if (!url.href.startsWith(`${OPENCODE_GO_ROOT}/`) || url.search || url.hash) return fallback;
  return url.href.replace(/\/+$/, "");
}

export function opencodeGoCacheSession(): string | undefined {
  const session = currentSessionAffinity();
  return session && unrecordedTransportStorage.getStore() ? `${session}:preflight` : session;
}

export function opencodeGoSessionId(seed?: string): string {
  const affinity = opencodeGoCacheSession();
  const source = affinity ?? seed ?? (fallbackSession ??= randomBytes(32).toString("hex"));
  return `ses_${createHash("sha256").update(`clai-opencode-go\0${source}`).digest("hex")}`;
}

export function opencodeGoHeaders(apiKey: string, sessionId?: string): Record<string, string> {
  return {
    "user-agent": `clai/${VERSION}`,
    "x-opencode-session": sessionId ?? opencodeGoSessionId(),
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
  };
}

function catalogKey(connection: OpenCodeGoConnection): string {
  return createHash("sha256")
    .update(JSON.stringify([connection.root, connection.apiKey]))
    .digest("hex");
}

function isChatEntry(entry: unknown, facts: CatalogFacts): boolean {
  const record = asRecord(entry);
  if (typeof record?.type === "string") return record.type === "chat";
  if (NON_CHAT_MODEL_ID.test(facts.id)) return false;
  if (facts.apis?.length) return facts.wireApi !== undefined;
  return typeof record?.id === "string" && Boolean(record.id.trim());
}

export function parseOpenCodeGoCatalog(payload: unknown): OpenCodeGoCatalog {
  const data = asRecord(payload)?.data;
  if (!Array.isArray(data)) {
    throw new ProviderError("OpenCode Go returned an invalid model catalog.");
  }
  const models = new Map<string, CatalogFacts>();
  for (const entry of data) {
    const parsed = parseCatalogFacts(entry);
    if (!parsed || !isChatEntry(entry, parsed)) continue;
    models.set(parsed.id, { ...parsed, wireApi: parsed.wireApi ?? "chat-completions" });
  }
  return { models: [...models.values()], ids: [...models.keys()].sort() };
}

async function fetchGoMetadata(connection: OpenCodeGoConnection, resource: "models" | "usage"): Promise<unknown> {
  const signal = AbortSignal.timeout(CATALOG_TIMEOUT_MS);
  const response = await fetch(`${connection.root}/v1/${resource}`, {
    headers: {
      accept: "application/json",
      "user-agent": `clai/${VERSION}`,
      authorization: `Bearer ${connection.apiKey}`,
    },
    redirect: "error",
    signal,
  });
  if (!response.ok) {
    const body = await readBodyCapped(response, MAX_CATALOG_BYTES, signal).catch(() => "");
    throw new ProviderError(
      `OpenCode Go ${resource === "models" ? "model catalog" : "subscription check"} failed with HTTP ${response.status}`,
      response.status,
      body,
    );
  }
  return JSON.parse(await readBodyCapped(response, MAX_CATALOG_BYTES, signal));
}

async function fetchCatalog(connection: OpenCodeGoConnection): Promise<OpenCodeGoCatalog> {
  return parseOpenCodeGoCatalog(await fetchGoMetadata(connection, "models"));
}

export async function pingOpenCodeGo(auth: ProviderAuth): Promise<void> {
  const connection = opencodeGoConnection(auth);
  if (connection.root === OPENCODE_GO_ROOT) {
    const payload = asRecord(await fetchGoMetadata(connection, "usage"));
    if (!asRecord(payload?.usage)) throw new ProviderError("OpenCode Go returned an invalid usage response.");
  }
  await listOpenCodeGoModels(auth);
}

function loadCatalog(connection: OpenCodeGoConnection, key: string): Promise<OpenCodeGoCatalog> {
  const fresh = cache.fresh(key);
  if (fresh) return Promise.resolve(fresh);
  const existing = pending.get(key);
  if (existing) return existing;
  const task = fetchCatalog(connection)
    .then((catalog) => {
      if (pending.get(key) === task) cache.store(catalog, key);
      return catalog;
    })
    .finally(() => {
      if (pending.get(key) === task) pending.delete(key);
    });
  pending.set(key, task);
  return task;
}

function publishCatalog(catalog: OpenCodeGoCatalog): void {
  registerModelCatalog(
    "opencode-go",
    catalog.models.map((facts) => ({
      id: facts.id,
      facts,
      vision: facts.vision,
      reasoning: facts.reasoning?.supported,
    })),
  );
}

export async function listOpenCodeGoModels(auth: ProviderAuth): Promise<string[]> {
  const connection = opencodeGoConnection(auth);
  const key = catalogKey(connection);
  const catalog = await loadCatalog(connection, key);
  if (cache.fresh(key) === catalog) publishCatalog(catalog);
  return [...catalog.ids];
}

function awaitCatalog(
  work: Promise<OpenCodeGoCatalog>,
  signal: AbortSignal | undefined,
): Promise<OpenCodeGoCatalog> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const abort = (): void => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}

export async function withOpenCodeGoModelMetadata<T>(
  _model: string,
  auth: ProviderAuth,
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  const connection = opencodeGoConnection(auth);
  const key = catalogKey(connection);
  const catalog = await awaitCatalog(loadCatalog(connection, key), signal).catch(() => cache.stale(key));
  signal?.throwIfAborted();
  const entries = catalog?.models.map((facts) => ({ id: facts.id, facts })) ?? [];
  const result = await withModelCatalogFacts("opencode-go", entries, run, key);
  if (catalog && !currentIsolatedSessionAffinity() && cache.fresh(key) === catalog) {
    publishCatalog(catalog);
  }
  return result;
}

export function opencodeGoWireApi(model: string): RequestFingerprintSerializerId {
  return modelCatalogFacts("opencode-go", model)?.wireApi ?? "chat-completions";
}

export function resetOpenCodeGoCatalogForTesting(): void {
  cache.clear();
  pending.clear();
  fallbackSession = undefined;
}

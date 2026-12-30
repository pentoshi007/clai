import { createHash } from "node:crypto";
import type {
  CompletionRequest,
  CompletionResult,
  ReasoningPreference,
} from "../types.js";
import { defaultModels, type LlmProvider, type ProviderAuth } from "./provider.js";
import { cachePolicyFields } from "./cache-policy-fields.js";
import { ProviderError, readJson } from "./http.js";
import { displayReasoningEfforts, registerModelCatalog, type CatalogModel } from "./capabilities.js";
import { catalogEffortList, type CatalogFacts } from "./catalog-facts.js";
import { scopedCatalogRouteKey, withModelCatalogFacts } from "./catalog-context.js";
import { mainEffortProbe } from "./main-effort-discovery.js";
import { runGenerationAttempt } from "./operation-usage.js";
import { META_STREAM_TERMINAL } from "./stream-terminal.js";
import {
  metaReasoningEffort,
  metaReasoningSummary,
} from "./meta-effort.js";
import { enrichMetaModels, needsMetaDetails, parseMetaModels } from "./meta-models.js";
import {
  responsesComplete,
  responsesStream,
  type ResponsesDialectConfig,
} from "./responses-dialect.js";
import { awaitModelList, modelListLoader, onModelListInvalidated } from "./model-list-cache.js";
import { currentIsolatedSessionAffinity } from "./session-affinity.js";

export { parseResponsesUsage as parseMetaUsage } from "./responses-dialect.js";

const baseUrl = "https://api.meta.ai/v1";
const clientCatalogUrl = "https://api.meta.ai/muse-code/models";

const modelCache = modelListLoader<CatalogModel[]>("meta");
let catalogRevision = 0;
onModelListInvalidated("meta", () => {
  catalogRevision += 1;
});

function catalogKey(auth: ProviderAuth): string {
  return createHash("sha256").update(auth.apiKey?.trim() ?? "").digest("hex");
}

function toCatalogModel(facts: CatalogFacts): CatalogModel {
  const reasoning = facts.reasoning?.supported;
  const reasoningEfforts = catalogEffortList(facts.reasoning?.supportedEfforts);
  return {
    id: facts.id,
    facts,
    ...(facts.vision === undefined ? {} : { vision: facts.vision }),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(reasoningEfforts === undefined ? {} : { reasoningEfforts }),
  };
}

async function fetchCatalogJson(url: string, apiKey: string): Promise<unknown> {
  const signal = AbortSignal.timeout(10_000);
  const response = await fetch(url, {
    headers: {
      accept: "application/json",
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    },
    redirect: "error",
    signal,
  });
  return readJson<unknown>(response, signal);
}

async function fetchMetaModels(apiKey: string): Promise<CatalogModel[]> {
  const parsed = parseMetaModels(await fetchCatalogJson(`${baseUrl}/models`, apiKey));
  const enriched = parsed.some(needsMetaDetails)
    ? await fetchCatalogJson(clientCatalogUrl, apiKey)
      .then((details) => enrichMetaModels(parsed, details))
      .catch(() => parsed)
    : parsed;
  return enriched.map(toCatalogModel);
}

async function withMetaModelMetadata<T>(
  _model: string,
  auth: ProviderAuth,
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  const apiKey = auth.apiKey?.trim() ?? "";
  const key = catalogKey(auth);
  if (scopedCatalogRouteKey("meta") === key) return run();
  const isolated = currentIsolatedSessionAffinity();
  const version = isolated ? catalogRevision : ++catalogRevision;
  const models = await awaitModelList(
    modelCache.load(key, () => fetchMetaModels(apiKey)),
    signal,
  ).catch((error: unknown) => {
    if (error instanceof ProviderError && (error.status === 401 || error.status === 403)) throw error;
    return modelCache.stale(key) ?? [];
  });
  signal?.throwIfAborted();
  const result = await withModelCatalogFacts("meta", models, run, key);
  if (!isolated && version === catalogRevision && models.length > 0 && modelCache.fresh(key) === models) {
    registerModelCatalog("meta", models);
  }
  return result;
}

function metaReasoningPayload(
  reasoning: ReasoningPreference | undefined,
  model: string,
): Record<string, unknown> | undefined {
  const probe = mainEffortProbe("meta", model);
  const efforts = probe ? [probe] : displayReasoningEfforts("meta", model);
  const requested = reasoning?.enabled ? reasoning.effort : "none";
  const effort = metaReasoningEffort(requested, model, efforts);
  if (effort === undefined) return undefined;
  return reasoning?.enabled
    ? { effort, summary: metaReasoningSummary(effort) }
    : { effort };
}

const META_RESPONSES_CONFIG: ResponsesDialectConfig = {
  baseUrl,
  providerId: "meta",
  displayName: "Meta Model API",
  artifactDialect: "meta-responses",
  terminalPolicy: META_STREAM_TERMINAL,
  buildHeaders(auth, accept) {
    return {
      "content-type": "application/json",
      accept,
      authorization: `Bearer ${auth.apiKey}`,
    };
  },
  reasoningPayload(reasoning, model) {
    return metaReasoningPayload(reasoning, model ?? defaultModels.meta);
  },
  bodyExtras(context) {
    return {
      store: false,
      ...cachePolicyFields({
        provider: "meta",
        model: context.model,
        messages: context.messages,
        purpose: context.purpose,
        policy: { kind: "affinity-key", affinityField: "prompt_cache_key" },
      }),
      prompt_cache_retention: "24h",
      include: ["reasoning.encrypted_content"],
    };
  },
};

export const metaProvider: LlmProvider = {
  id: "meta",
  reasoningStyle: "meta",
  displayName: "Meta Model API",
  defaultModel: defaultModels.meta,
  envVar: "MODEL_API_KEY",
  validateKey: (key: string) => /^[A-Za-z0-9_.-]{8,}$/.test(key),
  withModelMetadata: withMetaModelMetadata,
  async listModels(auth: ProviderAuth): Promise<string[]> {
    const key = catalogKey(auth);
    const cached = modelCache.fresh(key);
    if (cached) {
      registerModelCatalog("meta", cached);
      return cached.map((model) => model.id).sort();
    }
    const version = ++catalogRevision;
    try {
      const models = await modelCache.load(key, () => fetchMetaModels(auth.apiKey?.trim() ?? ""));
      if (version === catalogRevision) registerModelCatalog("meta", models);
      return models.map((model) => model.id).sort();
    } catch {
      return [];
    }
  },
  async ping(auth: ProviderAuth): Promise<void> {
    if (!auth.apiKey) throw new Error("Meta Model API key is required");
    await fetchCatalogJson(`${baseUrl}/models`, auth.apiKey);
  },
  async complete(
    request: CompletionRequest,
    auth: ProviderAuth,
  ): Promise<CompletionResult> {
    if (!auth.apiKey) throw new Error("Meta Model API key is required");
    const model = request.model ?? defaultModels.meta;
    return runGenerationAttempt(
      request,
      {
        provider: "meta",
        model,
        mode: "complete",
        reason: request.attemptReason ?? "initial",
      },
      () => withMetaModelMetadata(model, auth, request.signal,
        () => responsesComplete(META_RESPONSES_CONFIG, request, auth, model)),
    );
  },
  async stream(
    request: CompletionRequest,
    auth: ProviderAuth,
    onToken: (token: string) => void,
  ): Promise<CompletionResult> {
    if (!auth.apiKey) throw new Error("Meta Model API key is required");
    const model = request.model ?? defaultModels.meta;
    return runGenerationAttempt(
      request,
      {
        provider: "meta",
        model,
        mode: "stream",
        reason: request.attemptReason ?? "initial",
      },
      () => withMetaModelMetadata(model, auth, request.signal,
        () => responsesStream(META_RESPONSES_CONFIG, request, auth, onToken, model)),
    );
  },
};

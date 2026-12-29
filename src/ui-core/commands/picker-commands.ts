
import { getProvider } from "../../llm/router.js";
import { listProviderModels } from "../../llm/model-discovery.js";
import { isFallbackModelList } from "../../llm/model-list-cache.js";
import { modelMaxOutputTokens, providerAdvertisedContextWindow } from "../../llm/context-windows.js";
import { GROK_BASE_URL } from "../../llm/grok-catalog.js";
import { isGrokProvider } from "../../llm/grok-family.js";
import { SUPERGROK_BASE_URL } from "../../llm/supergrok/supergrok-transport.js";
import { displayReasoningEfforts } from "../../llm/capabilities.js";
import {
  antigravityBaseModelId,
  antigravityModelMetadata,
} from "../../llm/antigravity/antigravity-models.js";
import { SUBQ_BASE_URL } from "../../llm/subq-catalog.js";
import { formatTokenCount } from "../../llm/token-usage.js";
import { defaultModels, normalizeEndpointUrl, redactSecrets } from "../../llm/provider.js";
import { assertProvider } from "../../llm/provider.js";
import { providerIds, type ProviderId } from "../../types.js";
import { getKnownModels } from "../../app/commands/catalog.js";
import { clearActiveProjectRoot } from "../../agent/project-root.js";
import { appendProviderEndpoint, getActiveProviderEndpoint, getCustomProviders, getConfig, getProviderModel } from "../../store/config.js";
import { saveSessionModel } from "../../store/session-model.js";
import {
  appendProviderKey,
  envValue,
  getProviderSecret,
  setProviderSecret,
} from "../../store/keys.js";
import type { CommandInvocation } from "../../app/commands/command.js";
import type { AppServices } from "../bootstrap/composition-root.js";
import { isSubagentSession } from "../agents/subagent-session.js";
import type { PickerOption } from "../rendering/picker-filter.js";
import { addCustomProviderFlow, removeCustomProviderFlow } from "./pickers/custom-provider.js";
export { handleReasoning, handleSearch } from "./pickers/search-reasoning.js";
export { handleOutput, handlePermissions, handlePlanPager } from "./pickers/output-pager.js";
export { handleHistory } from "./pickers/history.js";

const FALLBACK_LIST_ERROR = "the provider did not return a live list";
const REFRESH_ARGUMENT = "refresh";

interface ModelChoices {
  models: string[];
  source: "live" | "known";
  error?: string;
}

async function discoverModelChoices(provider: ProviderId, refresh?: boolean): Promise<ModelChoices> {
  try {
    const models = await listProviderModels(provider, { refresh });
    if (isFallbackModelList(models)) {
      return { models: models.length ? models : getKnownModels(provider), source: "known", error: FALLBACK_LIST_ERROR };
    }
    if (models.length || provider === "subq" || isGrokProvider(provider)) return { models, source: "live" };
    return { models: getKnownModels(provider), source: "known" };
  } catch (error) {
    const detail = redactSecrets(error instanceof Error ? error.message : String(error));
    return { models: getKnownModels(provider), source: "known", error: detail };
  }
}

function isStoredModelChoice(provider: ProviderId, current: string): boolean {
  if (provider !== "free" && /^free-[12]\//.test(current)) return false;
  return current === getProviderModel(provider);
}

export async function resolveModelsForProvider(
  provider: ProviderId,
  currentModel?: string | undefined,
  options: { readonly refresh?: boolean | undefined } = {},
): Promise<ModelChoices> {
  const impl = getProvider(provider);
  const list: ModelChoices = impl.listModels
    ? await discoverModelChoices(provider, options.refresh)
    : { models: getKnownModels(provider), source: "known" };
  let { models } = list;
  if (impl.sortModels && models.length) models = impl.sortModels(models);
  if (list.source === "known" && currentModel && !models.includes(currentModel) && isStoredModelChoice(provider, currentModel)) {
    models = [currentModel, ...models];
  }
  return { ...list, models };
}

function modelPickerDetails(provider: ProviderId, model: string): string | undefined {
  if (provider !== "subq" && !isGrokProvider(provider) && provider !== "antigravity" && provider !== "opencode-go") return undefined;
  const metadata = provider === "antigravity" ? antigravityModelMetadata(model) : undefined;
  const context = providerAdvertisedContextWindow(provider, model) ?? metadata?.maxTokens;
  const output = modelMaxOutputTokens(provider, model, metadata?.maxOutputTokens);
  const details = [context && `${formatTokenCount(context)} context`, output && `${formatTokenCount(output)} output`];
  if (isGrokProvider(provider) || provider === "antigravity" || provider === "opencode-go") {
    const efforts = displayReasoningEfforts(provider, model);
    details.push(efforts?.length ? `effort ${efforts.map((level) => level === "none" ? "off" : level).join(", ")}` : undefined);
  }
  return details.filter(Boolean).join(" · ") || undefined;
}

function showModelDiscovery(services: AppServices, provider: ProviderId, label: string, result: ModelChoices, refresh: boolean): void {
  if (result.error) {
    services.session.notice("warn", `could not refresh ${label} models: ${result.error} · showing known models`);
    return;
  }
  if (result.source === "live") {
    services.session.notice("info", `${label} · ${result.models.length} models (live${refresh ? ", refreshed" : ""})`);
    return;
  }
  if (getProvider(provider).listModels) services.session.notice("warn", `${label} model list empty from API · showing known models`);
}

export async function handleModel(
  services: AppServices,
  invocation: CommandInvocation,
): Promise<void> {
  const state = services.session.getState();
  const provider = state.provider ?? getConfig().defaultProvider;
  const arg = invocation.args.trim();
  const refresh = arg.toLowerCase() === REFRESH_ARGUMENT;
  if (arg && !refresh && arg !== "list" && arg !== "ls") {
    applyModel(services, provider, arg);
    return;
  }

  const currentModel = state.model ?? getProviderModel(provider);
  await openModelPicker(services, provider, currentModel, refresh ? "refresh" : "list");
}

async function openModelPicker(services: AppServices, provider: ProviderId, currentModel: string, action: "list" | "refresh" | "activate") {
  const refresh = action === "refresh";
  const label = getProvider(provider).displayName;
  const fetchingToastId = services.toast.info(`${refresh ? "refreshing" : "fetching"} ${label} models…`, {
    key: "model-fetch",
    sticky: true,
  });
  const choices = await resolveModelsForProvider(provider, currentModel, { refresh });
  const { models, source } = choices;
  services.toast.dismiss(fetchingToastId);
  showModelDiscovery(services, provider, label, choices, refresh);

  if (models.length === 0) {
    services.session.notice(
      "info",
      `no models for ${label} — type /model <name> to set one manually`,
    );
    return;
  }

  let activeModel = provider === "antigravity" ? antigravityBaseModelId(currentModel) : currentModel;
  if (action === "activate" && source === "live" && !models.includes(activeModel)) {
    currentModel = models[0]!;
    activeModel = currentModel;
    applyModel(services, provider, currentModel);
  }
  services.overlay.openPicker(
    {
      title: `Models · ${label}${source === "live" ? " · live" : ""}`,
      ...(isGrokProvider(provider) || provider === "subq" || provider === "antigravity" || provider === "opencode-go" ? { twoLine: true } : {}),
      options: models.map((value) => ({
        value,
        label: value,
        description: modelPickerDetails(provider, value),
        active: value === activeModel,
      })),
    },
    (value) => {
      applyModel(services, provider, value, models);
      services.overlay.close();
    },
  );
}

export const CATALOG_SEPARATOR = "\u001f";

export interface CatalogEntry {
  readonly provider: ProviderId;
  readonly model: string;
  readonly live: boolean;
}

async function configuredProviderIds(): Promise<ProviderId[]> {
  const custom = getCustomProviders().map((def) => def.id as ProviderId);
  const candidates: ProviderId[] = [...providerIds, ...custom];
  const configured = await Promise.all(
    candidates.map(async (provider) => {
      if (provider === "ollama" || provider === "free") return provider;
      const hasKey =
        Boolean(envValue(provider)) ||
        Boolean((await getProviderSecret(provider)).value);
      if (!hasKey) return undefined;
      if (provider === "modal" && !getActiveProviderEndpoint("modal")) {
        return undefined;
      }
      return provider;
    }),
  );
  return configured.filter((provider): provider is ProviderId => Boolean(provider));
}

export async function collectAllModels(
  options: { readonly refresh?: boolean | undefined } = {},
): Promise<{
  entries: CatalogEntry[];
  providers: number;
  liveProviders: number;
  failed: ProviderId[];
}> {
  const providers = await configuredProviderIds();
  const results = await Promise.all(
    providers.map(async (provider) => {
      try {
        const resolved = await resolveModelsForProvider(provider, undefined, options);
        return { provider, ...resolved };
      } catch (error) {
        return {
          provider,
          models: getKnownModels(provider),
          source: "known" as const,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }),
  );
  const entries: CatalogEntry[] = [];
  const failed: ProviderId[] = [];
  let liveProviders = 0;
  for (const result of results) {
    if (result.error) failed.push(result.provider);
    if (result.source === "live") liveProviders += 1;
    const seen = new Set<string>();
    for (const model of result.models) {
      const id = model.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      entries.push({
        provider: result.provider,
        model: id,
        live: result.source === "live",
      });
    }
  }
  entries.sort(
    (a, b) =>
      a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model),
  );
  return { entries, providers: providers.length, liveProviders, failed };
}

async function persistSessionModel(
  services: AppServices,
  provider: ProviderId,
  model: string,
): Promise<void> {
  if (isSubagentSession(services.session)) return;
  await saveSessionModel(services.session.sessionId, {
    provider,
    model,
    thinking: services.session.getState().thinking,
  });
}

async function switchToCatalogEntry(
  services: AppServices,
  entry: CatalogEntry,
): Promise<void> {
  const state = services.session.getState();
  const current = state.provider ?? getConfig().defaultProvider;
  if (entry.provider !== current) {
    services.session.setProvider(entry.provider);
    if (!isSubagentSession(services.session)) clearActiveProjectRoot();
  }
  services.session.setModel(entry.model);
  await persistSessionModel(services, entry.provider, entry.model);
  services.session.notice(
    "info",
    `provider → ${getProvider(entry.provider).displayName} · model → ${entry.model}`,
  );
}

export async function handleModels(
  services: AppServices,
  invocation: CommandInvocation,
): Promise<void> {
  const request = invocation.args.trim();
  const refreshPrefix = new RegExp(`^${REFRESH_ARGUMENT}(?:\\s+|$)`, "i").exec(request);
  const refresh = refreshPrefix !== null;
  const fetching = services.toast.info(
    refresh ? "refreshing models from all providers…" : "collecting models from all providers…",
    { key: "models-fetch", sticky: true },
  );
  const { entries, providers, liveProviders, failed } = await collectAllModels({ refresh });
  services.toast.dismiss(fetching);

  if (entries.length === 0) {
    services.session.notice(
      "warn",
      "no models found — configure a provider key with /set first",
    );
  }

  const typedFilter = (refreshPrefix ? request.slice(refreshPrefix[0].length) : request).trim();
  const filter = typedFilter.toLowerCase();
  if (filter) {
    const normalized = filter.replace(/\s+/g, "/");
    const matches = entries.filter((entry) => {
      const combined = `${entry.provider}/${entry.model}`.toLowerCase();
      return combined === normalized || combined.includes(normalized);
    });
    const exact = matches.find(
      (entry) => `${entry.provider}/${entry.model}`.toLowerCase() === normalized,
    );
    if (exact) {
      await switchToCatalogEntry(services, exact);
      return;
    }
    if (matches.length === 1) {
      await switchToCatalogEntry(services, matches[0]!);
      return;
    }
    if (matches.length === 0) {
      services.session.notice("warn", `no model matches "${typedFilter}"`);
      return;
    }
  }

  const state = services.session.getState();
  const activeProvider = state.provider ?? getConfig().defaultProvider;
  if (failed.length > 0) {
    services.session.notice(
      "warn",
      `could not refresh ${failed.map((provider) => getProvider(provider).displayName).join(", ")} · showing known models for those`,
    );
  }
  services.session.notice(
    "info",
    `${entries.length} models · ${providers} provider${providers === 1 ? "" : "s"} configured · ${liveProviders} live${refresh ? " · refreshed" : ""}`,
  );

  services.overlay.openPicker(
    {
      title: `All models · ${providers} providers`,
      searchDescription: true,
      twoLine: true,
      options: entries.map((entry) => ({
        value: `${entry.provider}${CATALOG_SEPARATOR}${entry.model}`,
        label: `${getProvider(entry.provider).displayName} / ${entry.model}`,
        description: [entry.live ? "live catalogue" : "known models", modelPickerDetails(entry.provider, entry.model)].filter(Boolean).join(" · "),
        active: entry.provider === activeProvider && entry.model === state.model,
      })),
    },
    (value) => {
      services.overlay.close();
      const separator = value.indexOf(CATALOG_SEPARATOR);
      if (separator <= 0) return;
      const provider = value.slice(0, separator);
      const model = value.slice(separator + 1);
      const entry = entries.find(
        (candidate) =>
          candidate.provider === provider && candidate.model === model,
      );
      if (!entry) return;
      void switchToCatalogEntry(services, entry);
    },
  );
}

function applyModel(
  services: AppServices,
  provider: ProviderId,
  model: string,
  options: readonly string[] = [],
): void {
  const index = Number.parseInt(model, 10);
  const next =
    Number.isInteger(index) && index >= 1 && index <= options.length
      ? options[index - 1]!
      : model;
  services.session.setModel(next);
  void persistSessionModel(services, provider, next).catch(() => undefined);
  services.session.notice("info", `model → ${next}`);
}

const ADD_CUSTOM_PROVIDER = "__add_custom_provider__";

const REMOVE_CUSTOM_PROVIDER = "__remove_custom_provider__";

const PROVIDER_BASE_URLS: Record<string, string> = {
  free: "https://opencode.ai/inference/v1, https://api.kilo.ai/api/gateway",
  gemini: "https://generativelanguage.googleapis.com/v1beta",
  openrouter: "https://openrouter.ai/api/v1",
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  grok: GROK_BASE_URL,
  supergrok: SUPERGROK_BASE_URL,
  river: "https://api.river.ai/v1",
  sarvam: "https://api.sarvam.ai/v2",
  mistral: "https://api.mistral.ai/v1",
  hinoki: "https://inference.hinoki.security/v1",
  nvidia: "https://integrate.api.nvidia.com/v1",
  agentrouter: "https://agentrouter.org/v1",
  constellation: "https://gateway.constellationgate.ai/v1",
  "aws-mantle": "https://bedrock-mantle.ap-south-1.api.aws/anthropic/v1",
  bynara: "https://router.bynara.id/v1",
  "qwen-cloud": "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
  lightning: "https://lightning.ai/api/v1",
  tokenrouter: "https://api.tokenrouter.com/v1",
  meta: "https://api.meta.ai/v1",
  fireworks: "https://api.fireworks.ai/inference/v1",
  hetzner: "https://inference.hetzner.com/api/v1",
  orcarouter: "https://api.orcarouter.ai/v1",
  "merge-gateway": "https://api-gateway.merge.dev/v1/openai",
  explabs: "https://api.experientiallabs.ai/v1",
  vercel: "https://ai-gateway.vercel.sh/v1",
  deepseek: "https://api.deepseek.com",
  kimi: "https://api.moonshot.ai/v1",
  mimo: "https://api.xiaomimimo.com/v1",
  glm: "https://api.z.ai/api/paas/v4",
  minimax: "https://api.minimaxi.chat/v1",
  freebuff: "https://www.codebuff.com/api/v1",
  cline: "https://api.cline.bot/api/v1",
  codex: "https://chatgpt.com/backend-api/codex",
  copilot: "https://api.githubcopilot.com",
  kiro: "https://runtime.us-east-1.kiro.dev/generateAssistantResponse",
  omnirush: "https://omnirush.ai/omnirush/v1",
  qoder: "https://api1.qoder.sh",
  tokenharbor: "https://tokenharbor.ai/v1",
  refuseless: "https://api.refuseless.com/v1",
  unrestricted: "https://api.unrestricted.sh/v1",
  unaligned: "https://api.unaligned.pw/openai/v1",
  respan: "https://gateway.respan.ai/v1",
  silkcompute: "https://api.silkcompute.com/v1",
  subq: SUBQ_BASE_URL,
  antigravity: "https://daily-cloudcode-pa.googleapis.com",
  "opencode-go": "https://opencode.ai/inference/go",
};

function providerBaseUrl(provider: ProviderId): string | undefined {
  if (provider === "ollama") return getConfig().ollamaHost || "http://localhost:11434";
  if (provider === "modal") return getActiveProviderEndpoint("modal") || "not set";
  return getActiveProviderEndpoint(provider) || PROVIDER_BASE_URLS[provider];
}

export function handleProvider(services: AppServices, invocation: CommandInvocation): void {
  if (invocation.args) {
    try {
      void activateProvider(services, assertProvider(invocation.args.trim()));
    } catch {
      services.session.notice("warn", `unknown provider: ${invocation.args.trim()}`);
    }
    return;
  }
  void (async () => {
    const current = services.session.getState().provider ?? getConfig().defaultProvider;
    const { getCustomProviders } = await import("../../store/config.js");
    const custom = getCustomProviders();
    const options: PickerOption[] = [
      {
        value: ADD_CUSTOM_PROVIDER,
        label: "+ Add custom provider",
        description: "connect Chat Completions, Responses, or Anthropic Messages endpoint",
      },
      ...(custom.length > 0
        ? [
            {
              value: REMOVE_CUSTOM_PROVIDER,
              label: "− Remove custom provider",
              description: `${custom.length} custom provider${custom.length === 1 ? "" : "s"} · delete a definition + its keys`,
            },
          ]
        : []),
      ...providerIds.map((value) => {
        const baseUrl = providerBaseUrl(value);
        const p = getProvider(value);
        const label = p?.displayName ?? value;
        return {
          value,
          label,
          ...(baseUrl ? { description: `(${baseUrl})` } : {}),
          active: value === current,
        };
      }),
      ...custom.map((def) => ({
        value: def.id,
        label: def.id,
        description: `(${def.baseUrl})`,
        active: def.id === current,
      })),
    ];
    services.overlay.openPicker(
      {
        title: "Providers",
        searchDescription: false,
        options,
      },
      (value) => {
        if (value === ADD_CUSTOM_PROVIDER) {
          void addCustomProviderFlow(services);
          return;
        }
        if (value === REMOVE_CUSTOM_PROVIDER) {
          void removeCustomProviderFlow(services.agents.main);
          return;
        }
        void activateProvider(services, assertProvider(value));
      },
    );
  })();
}

async function signInQoder(services: AppServices): Promise<boolean> {
  const { runQoderAuthForUI } = await import("./keys/qoder.js");
  const { storeQoderAccount } = await import("../../llm/qoder/qoder-accounts.js");
  const credential = await runQoderAuthForUI(services);
  if (!credential) {
    services.session.notice("info", "cancelled · provider unchanged");
    return false;
  }
  try {
    await storeQoderAccount(credential, true);
    return true;
  } catch (error) {
    services.session.notice("warn", `Could not save Qoder sign-in: ${error instanceof Error ? error.message : String(error)} · provider unchanged`);
    return false;
  }
}

async function signInSupergrok(services: AppServices): Promise<boolean> {
  const { runSupergrokAuthForUI } = await import("./keys/supergrok.js");
  const { storeSupergrokAccount } = await import("../../llm/supergrok/supergrok-accounts.js");
  const credential = await runSupergrokAuthForUI(services);
  if (!credential) {
    services.session.notice("info", "cancelled · provider unchanged");
    return false;
  }
  try {
    await storeSupergrokAccount(credential, true);
    return true;
  } catch (error) {
    services.session.notice("warn", `Could not save Grok sign-in: ${error instanceof Error ? error.message : String(error)} · provider unchanged`);
    return false;
  }
}

async function signInAntigravity(services: AppServices): Promise<boolean> {
  const { runAntigravityAuthForUI } = await import("./keys/antigravity.js");
  const { storeAntigravityCredential } = await import("../../llm/antigravity/antigravity-auth.js");
  const tokens = await runAntigravityAuthForUI(services);
  if (!tokens) {
    services.session.notice("info", "cancelled · provider unchanged");
    return false;
  }
  try {
    await storeAntigravityCredential(tokens);
    return true;
  } catch (error) {
    services.session.notice("warn", `Could not save Antigravity sign-in: ${error instanceof Error ? error.message : String(error)} · provider unchanged`);
    return false;
  }
}

async function signInWithEncodedKey(services: AppServices, next: "codex" | "kiro"): Promise<boolean> {
  const auth = await import("./key-commands.js");
  if (next === "codex") {
    const { encodeCodexKey } = await import("../../llm/codex-auth.js");
    const credential = await auth.runCodexAuthForUI(services);
    if (!credential) return false;
    const manualKey = "manualKey" in credential && typeof credential.manualKey === "string" ? credential.manualKey : undefined;
    await appendProviderKey(next, manualKey ?? encodeCodexKey(credential));
    return true;
  }
  const { encodeKiroKey } = await import("../../llm/kiro-auth.js");
  const credential = await auth.runKiroAuthForUI(services);
  if (!credential) return false;
  await appendProviderKey(next, encodeKiroKey(credential), {
    ...(credential.refreshToken ? { refreshToken: credential.refreshToken } : {}),
    ...(credential.expiresAt !== undefined ? { expiresAt: credential.expiresAt } : {}),
  });
  return true;
}

async function signInProvider(services: AppServices, next: ProviderId): Promise<boolean | undefined> {
  if (next === "antigravity") return signInAntigravity(services);
  if (next === "codex" || next === "kiro") return signInWithEncodedKey(services, next);
  if (next === "cline" || next === "omnirush") return signInWithTokens(services, next);
  if (next !== "copilot" && next !== "freebuff") return undefined;
  const auth = await import("./key-commands.js");
  const token = next === "copilot" ? await auth.runCopilotAuthForUI(services) : await auth.runFreebuffAuthForUI(services);
  if (!token) return false;
  await appendProviderKey(next, token);
  return true;
}

async function signInWithTokens(services: AppServices, next: "cline" | "omnirush"): Promise<boolean> {
  const { runClineAuthForUI, runOmnirushAuthForUI } = await import("./key-commands.js");
  if (next === "omnirush") {
    const tokens = await runOmnirushAuthForUI(services);
    if (!tokens) return false;
    await appendProviderKey(next, tokens.accessToken, { refreshToken: tokens.refreshToken });
    return true;
  }
  const tokens = await runClineAuthForUI(services);
  if (!tokens) return false;
  await appendProviderKey(next, tokens.accessToken, {
    ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
    ...(tokens.expiresAt !== undefined ? { expiresAt: tokens.expiresAt } : {}),
  });
  return true;
}

async function ensureProviderCredentials(services: AppServices, next: ProviderId): Promise<boolean> {
  if (next === "modal") return ensureModalCredentials(services);
  if (next === "ollama" || next === "free" || envValue(next) || (await getProviderSecret(next)).value) return true;
  services.overlay.close();
  if (next === "qoder") return signInQoder(services);
  if (next === "supergrok") return signInSupergrok(services);
  if (next === "antigravity") return signInAntigravity(services);
  const result = await signInProvider(services, next);
  if (result === undefined) return promptProviderKey(services, next);
  if (!result) {
    services.overlay.close();
    services.session.notice("info", "cancelled · provider unchanged");
  }
  return result;
}

async function promptProviderKey(services: AppServices, next: ProviderId): Promise<boolean> {
  const label = getProvider(next).displayName;
  const key = await services.overlay.openSecret({
    title: `${label} API key`,
    prompt: `No API key is configured for ${label}. Enter it now to activate this provider.`,
  });
  const value = key?.trim();
  if (!value) {
    services.session.notice("info", "cancelled · provider unchanged");
    return false;
  }
  if (!getProvider(next).validateKey(value)) {
    services.session.notice("warn", `invalid API key format for ${label} · provider unchanged`);
    return false;
  }
  await setProviderSecret(next, value);
  return true;
}

async function activateProvider(services: AppServices, next: ProviderId): Promise<void> {
  if (!(await ensureProviderCredentials(services, next))) return;
  const label = getProvider(next).displayName;
  let model = getProviderModel(next);
  const isFreeModel = model.startsWith("free-1/") || model.startsWith("free-2/");
  if (isFreeModel && next !== "free") model = defaultModels[next];
  services.session.setProvider(next);
  services.session.setModel(model);
  await persistSessionModel(services, next, model);
  services.overlay.close();
  services.session.notice("info", `provider → ${label} · model → ${model}`);
  await openModelPicker(services, next, model, "activate");
}

async function ensureModalCredentials(services: AppServices): Promise<boolean> {
  const hasToken =
    Boolean(envValue("modal")) || Boolean((await getProviderSecret("modal")).value);

  if (!getActiveProviderEndpoint("modal")) {
    services.overlay.close();
    const answer = await services.overlay.openSecret({
      title: hasToken ? "Modal endpoint URL" : "Modal endpoint URL (1 of 2)",
      prompt:
        "Paste your Modal endpoint URL, e.g. https://<workspace>--ep-<endpoint>.<region>.modal.direct",
      reveal: true,
    });
    const url = answer?.trim();
    if (!url) {
      services.session.notice("info", "cancelled · provider unchanged");
      return false;
    }
    const endpoint = normalizeEndpointUrl(url);
    appendProviderEndpoint("modal", endpoint);
    services.session.notice("info", `modal endpoint → ${endpoint}`);
  }

  if (!hasToken) {
    services.overlay.close();
    const answer = await services.overlay.openSecret({
      title: "Modal proxy token (2 of 2)",
      prompt:
        "Enter the proxy token pair as <token-id>:<token-secret> — create one with: modal workspace proxy-tokens create",
    });
    const token = answer?.trim();
    if (!token) {
      services.session.notice("info", "cancelled · provider unchanged");
      return false;
    }
    if (/^https?:\/\//i.test(token)) {
      const endpoint = normalizeEndpointUrl(token);
      appendProviderEndpoint("modal", endpoint);
      services.session.notice(
        "warn",
        `saved that as the endpoint (${endpoint}) · modal still needs a wk-…:ws-… token pair — run /provider modal again`,
      );
      return false;
    }
    if (!getProvider("modal").validateKey(token)) {
      services.session.notice(
        "warn",
        "expected a proxy token pair like wk-tokenId:ws-tokenSecret · provider unchanged",
      );
      return false;
    }
    await setProviderSecret("modal", token);
  }

  return true;
}

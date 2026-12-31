import { gatewayEnvPrefix, mapGateways } from "../../llm/gateways/registry.js";
import type { CustomProviderDef } from "../../llm/custom-providers.js";
import { defaultModels, sanitizeProviderModel } from "../../llm/provider.js";
import { safeCwd } from "../../os/cwd.js";
import { DEFAULT_PERMISSION_MODE, configuredPermissionMode, type PermissionMode } from "../../safety/permission-mode.js";
import { fixOwnerSync, handlePermissionError } from "../../os/permissions.js";
import { DEFAULT_EXA_SEARCH_TYPE } from "../../tools/web/types.js";
import type { ExaSearchType, SearchProviderId } from "../../tools/web/types.js";
import { providerIds } from "../../types.js";
import type { ProviderId, ReasoningPreference } from "../../types.js";
import { DEFAULT_IDENTITY, type Identity } from "../../identity.js";
import Conf from "conf";
import { statSync } from "node:fs";
import { dirname } from "node:path";
import { getConfigDirectory } from "../../os/user-identity.js";

export interface ProviderEndpoints {
  urls: string[];
  activeIndex: number;
  disabledUrls?: string[] | undefined;
}

export interface SubagentModelEntry {
  provider: string;
  model: string;
  disabled?: boolean | undefined;
}

export interface SubagentModelConfig {
  entries: SubagentModelEntry[];
  activeIndex: number;
}

export const MAX_PROVIDER_ENDPOINTS = 10;

const endpointEnvVars: Partial<Record<ProviderId, string>> = {
  grok: "XAI_BASE_URL",
  mistral: "MISTRAL_BASE_URL",
  hinoki: "HINOKI_BASE_URL",
  sarvam: "SARVAM_BASE_URL",
  modal: "MODAL_BASE_URL",
  lightning: "LIGHTNING_BASE_URL",
  tokenrouter: "TOKENROUTER_BASE_URL",
  tokenharbor: "TOKENHARBOR_BASE_URL",
  refuseless: "REFUSELESS_BASE_URL",
  unrestricted: "UNRESTRICTED_BASE_URL",
  unaligned: "UNALIGNED_BASE_URL",
  respan: "RESPAN_GATEWAY_BASE_URL",
  silkcompute: "SILK_BASE_URL",
  subq: "SUBQ_BASE_URL",
  "opencode-go": "OPENCODE_GO_BASE_URL",
  ...mapGateways((id) => `${gatewayEnvPrefix(id)}_BASE_URL`),
};

function providerEndpointEnvVar(provider: ProviderId): string | undefined {
  if (endpointEnvVars[provider]) return endpointEnvVars[provider];
  const def = findCustomProviderDefSync(provider);
  return def?.baseUrlEnv ?? def?.profile?.baseUrlEnv;
}

export type LearnedVisionEntry = boolean | { vision: boolean; at: string };

export interface LearnedRouteEntry {
  readonly at: string;
  readonly controlDialect?: string | undefined;
  readonly vision?: boolean | undefined;
  readonly reasoning?: boolean | undefined;
  readonly reasoningMandatory?: boolean | undefined;
  readonly acceptedEfforts?: readonly string[] | undefined;
  readonly rejectedEfforts?: readonly string[] | undefined;
  readonly rejectedFields?: readonly string[] | undefined;
}

export interface ClaiConfig {
  defaultProvider: ProviderId;
  defaultModel: string;
  providerModels: Partial<Record<ProviderId, string>>;
  subagentModels?: SubagentModelConfig | undefined;
  subagentStrategy?: "auto" | "peer" | "tiered" | undefined;
  allowAlwaysTools: string[];
  pentestAuthorized: boolean;
  defaultIdentity?: Identity | undefined;
  sandboxRoots: string[];
  ollamaHost: string;
  /**
   * @deprecated Superseded by `providerEndpoints.modal`. Still read once so
   * configs written before multi-endpoint support keep working.
   */
  modalBaseUrl: string;
  providerEndpoints: Partial<Record<ProviderId, ProviderEndpoints>>;
  telemetry: boolean;
  lastUpdateCheck: number;
  thinking: ReasoningPreference;
  freeOnly: boolean;
  providerFallback: boolean;
  rtk: boolean;
  offline: boolean;
  parserStrict: boolean;
  privateMode: boolean;
  saveToolOutputs: boolean;
  historyRetentionLimit: number;
  sandboxReads: boolean;
  activeSearchProvider: SearchProviderId;
  exaSearchType: ExaSearchType;
  namingProvider?: ProviderId | undefined;
  namingModel?: string | undefined;
  /** When true, bypass the OS keychain and always use plaintext file storage. */
  disableKeychain: boolean;
  permissions?: PermissionMode;
  learnedVisionCapabilities: Record<string, LearnedVisionEntry>;
  learnedRouteCapabilities?: Record<string, LearnedRouteEntry>;
  toolCalling?: "auto" | "native" | "text";
  fsPassthroughCapChars?: number;
  adaptiveMaxTokens?: boolean;
  freeTierContextGuard?: boolean;
  freeTierFailThreshold?: number;
  toolResultDedup?: boolean;
  slimNativePrompt?: boolean;
  planDeltas?: boolean;
  contextLimitTokens?: Record<string, number>;
  customProviders?: CustomProviderDef[];
  hackerOrchestration?: boolean;
}

export function isHackerOrchestrationFeatureEnabled(config: Pick<ClaiConfig, "hackerOrchestration">): boolean {
  return config.hackerOrchestration !== false;
}

const defaults: ClaiConfig = {
  defaultProvider: "free",
  defaultModel: defaultModels.free,
  providerModels: {},
  allowAlwaysTools: [],
  pentestAuthorized: false,
  defaultIdentity: DEFAULT_IDENTITY,
  sandboxRoots: [safeCwd()],
  ollamaHost: "http://localhost:11434",
  modalBaseUrl: "",
  providerEndpoints: {},
  telemetry: false,
  lastUpdateCheck: 0,
  thinking: { enabled: false, effort: "medium" },
  freeOnly: false,
  providerFallback: false,
  rtk: false,
  offline: false,
  parserStrict: false,
  privateMode: false,
  saveToolOutputs: false,
  historyRetentionLimit: 0,
  sandboxReads: false,
  activeSearchProvider: "duckduckgo",
  exaSearchType: DEFAULT_EXA_SEARCH_TYPE,
  disableKeychain: false,
  permissions: DEFAULT_PERMISSION_MODE,
  toolCalling: "auto",
  fsPassthroughCapChars: 64_000,
  adaptiveMaxTokens: true,
  freeTierContextGuard: true,
  freeTierFailThreshold: 2,
  toolResultDedup: true,
  slimNativePrompt: true,
  planDeltas: true,
  learnedVisionCapabilities: {},
  learnedRouteCapabilities: {},
  contextLimitTokens: {},
  customProviders: [],
};

export const store = (() => {
  try {
    const directory = getConfigDirectory();
    const s = new Conf<ClaiConfig>({
      projectName: "clai",
      ...(directory ? { cwd: directory } : {}),
      defaults,
    });
    const dir = dirname(s.path);
    fixOwnerSync(dir);
    fixOwnerSync(s.path);
    return s;
  } catch (err: any) {
    handlePermissionError(err);
  }
})();

let cachedConfig: { key: string; value: ClaiConfig } | undefined;

function configFileKey(): string | undefined {
  try {
    const info = statSync(store.path);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return undefined;
  }
}

function invalidateConfigCache(): void {
  cachedConfig = undefined;
}

function cloneConfig(config: ClaiConfig): ClaiConfig {
  const providerEndpoints: Partial<Record<ProviderId, ProviderEndpoints>> = {};
  for (const [provider, value] of Object.entries(config.providerEndpoints ?? {}) as Array<
    [ProviderId, ProviderEndpoints]
  >) {
    providerEndpoints[provider] = {
      urls: [...(value?.urls ?? [])],
      activeIndex: value?.activeIndex ?? 0,
    };
  }
  return {
    ...config,
    providerEndpoints,
    providerModels: { ...config.providerModels },
    ...(config.subagentModels
      ? {
          subagentModels: {
            entries: config.subagentModels.entries.map((entry) => ({ ...entry })),
            activeIndex: config.subagentModels.activeIndex,
          },
        }
      : {}),
    allowAlwaysTools: [...config.allowAlwaysTools],
    sandboxRoots: [...config.sandboxRoots],
    thinking: { ...config.thinking },
    contextLimitTokens: { ...(config.contextLimitTokens ?? {}) },
    customProviders: (config.customProviders ?? []).map((d) => ({ ...d })),
  };
}

export function getConfig(): ClaiConfig {
  const key = configFileKey();
  if (key !== undefined && cachedConfig?.key === key) {
    return cloneConfig(cachedConfig.value);
  }
  const resolved = readConfigFromStore();
  const freshKey = configFileKey();
  if (freshKey !== undefined) cachedConfig = { key: freshKey, value: resolved };
  return cloneConfig(resolved);
}

export function knownProviderId(
  id: string | undefined,
  custom: readonly CustomProviderDef[] | undefined,
): id is ProviderId {
  if (!id) return false;
  if ((providerIds as readonly string[]).includes(id)) return true;
  return (custom ?? []).some((def) => def.id === id);
}

function readConfigFromStore(): ClaiConfig {
  const current = store.store;
  const providerModels: Partial<Record<ProviderId, string>> = {};
  for (const [provider, model] of Object.entries(current.providerModels ?? {}) as Array<
    [ProviderId, string]
  >) {
    if (!knownProviderId(provider, current.customProviders)) continue;
    providerModels[provider] = sanitizeProviderModel(provider, model);
  }
  const defaultProvider = knownProviderId(
    current.defaultProvider,
    current.customProviders,
  )
    ? current.defaultProvider
    : defaults.defaultProvider;
  const defaultModel =
    defaultProvider === current.defaultProvider
      ? current.defaultModel
      : (providerModels[defaultProvider] ?? defaultModels[defaultProvider]);
  const permissions = configuredPermissionMode(current.permissions);
  return {
    ...current,
    saveToolOutputs: current.saveToolOutputs === true,
    permissions,
    defaultProvider,
    defaultModel: sanitizeProviderModel(defaultProvider, defaultModel),
    providerModels,
  };
}

export function findCustomProviderDefSync(
  id: string | ProviderId,
): CustomProviderDef | undefined {
  const list = getConfig().customProviders ?? [];
  const found = list.find((d) => d.id === id);
  return found ? { ...found } : undefined;
}

export function updateConfig(patch: Partial<ClaiConfig>): ClaiConfig {
  const next = { ...getConfig(), ...patch } satisfies ClaiConfig;
  const unsetKeys: (keyof ClaiConfig)[] = [];
  const nextRecord = next as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) {
      delete nextRecord[key];
      unsetKeys.push(key as keyof ClaiConfig);
    }
  }
  try {
    store.set(next);
    for (const key of unsetKeys) store.delete(key);
    fixOwnerSync(store.path);
  } catch (err: any) {
    handlePermissionError(err);
  }
  invalidateConfigCache();
  return getConfig();
}

export function getProviderEndpoints(provider: ProviderId): ProviderEndpoints {
  const config = getConfig();
  const stored = config.providerEndpoints?.[provider];
  const urls = (stored?.urls ?? []).map((url) => url.trim()).filter(Boolean);
  if (urls.length === 0 && provider === "modal") {
    const legacy = config.modalBaseUrl?.trim();
    if (legacy) urls.push(legacy);
  }
  if (urls.length === 0) {
    const customDef = findCustomProviderDefSync(provider);
    if (customDef?.baseUrl) urls.push(customDef.baseUrl);
  }
  const activeIndex =
    urls.length > 0
      ? Math.min(Math.max(stored?.activeIndex ?? 0, 0), urls.length - 1)
      : 0;
  const disabledUrls = (stored?.disabledUrls ?? []).filter((url) =>
    urls.includes(url),
  );
  return {
    urls,
    activeIndex,
    ...(disabledUrls.length > 0 ? { disabledUrls } : {}),
  };
}

export function setProviderEndpoints(
  provider: ProviderId,
  urls: readonly string[],
  activeIndex = 0,
  disabledUrls?: readonly string[],
): ProviderEndpoints {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of urls) {
    const url = raw.trim();
    if (!url || seen.has(url)) continue;
    seen.add(url);
    unique.push(url);
    if (unique.length >= MAX_PROVIDER_ENDPOINTS) break;
  }
  const previousDisabled = getConfig().providerEndpoints?.[provider]?.disabledUrls ?? [];
  const nextDisabled = (disabledUrls ?? previousDisabled).filter((url) =>
    unique.includes(url),
  );
  const next: ProviderEndpoints = {
    urls: unique,
    activeIndex:
      unique.length > 0 ? Math.min(Math.max(activeIndex, 0), unique.length - 1) : 0,
    ...(nextDisabled.length > 0 ? { disabledUrls: nextDisabled } : {}),
  };
  const providerEndpoints = { ...getConfig().providerEndpoints, [provider]: next };
  const patch: Partial<ClaiConfig> = { providerEndpoints };
  if (provider === "modal") patch.modalBaseUrl = "";
  updateConfig(patch);
  return next;
}

export function appendProviderEndpoint(
  provider: ProviderId,
  url: string,
): { endpoints: ProviderEndpoints; added: boolean } {
  const trimmed = url.trim();
  const current = getProviderEndpoints(provider);
  const existing = current.urls.indexOf(trimmed);
  if (existing >= 0) {
    return {
      endpoints: setProviderEndpoints(provider, current.urls, existing),
      added: false,
    };
  }
  if (current.urls.length >= MAX_PROVIDER_ENDPOINTS) {
    throw new Error(
      `at most ${MAX_PROVIDER_ENDPOINTS} endpoint URLs per provider`,
    );
  }
  const urls = [...current.urls, trimmed];
  return {
    endpoints: setProviderEndpoints(provider, urls, urls.length - 1),
    added: true,
  };
}

export function setActiveProviderEndpoint(
  provider: ProviderId,
  index: number,
): ProviderEndpoints {
  const current = getProviderEndpoints(provider);
  return setProviderEndpoints(provider, current.urls, index);
}

export function setProviderEndpointDisabled(
  provider: ProviderId,
  url: string,
  disabled: boolean,
): ProviderEndpoints {
  const current = getProviderEndpoints(provider);
  const trimmed = url.trim();
  const disabledUrls = new Set(current.disabledUrls ?? []);
  if (disabled) {
    if (current.urls.includes(trimmed)) disabledUrls.add(trimmed);
  } else {
    disabledUrls.delete(trimmed);
  }
  return setProviderEndpoints(
    provider,
    current.urls,
    current.activeIndex,
    [...disabledUrls],
  );
}

export function getActiveProviderEndpoint(provider: ProviderId): string {
  const envVar = providerEndpointEnvVar(provider);
  const fromEnv = envVar ? process.env[envVar]?.trim() : undefined;
  if (fromEnv) return fromEnv;
  const { urls, activeIndex, disabledUrls } = getProviderEndpoints(provider);
  if (urls.length === 0) return "";
  const disabled = new Set(disabledUrls ?? []);
  for (let offset = 0; offset < urls.length; offset += 1) {
    const candidate = urls[(activeIndex + offset) % urls.length]!;
    if (!disabled.has(candidate)) return candidate;
  }
  return "";
}

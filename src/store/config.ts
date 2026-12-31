
import type { ProviderId } from "../types.js";
import { gatewayIds, mapGateways } from "../llm/gateways/registry.js";
import type { ExaSearchType, SearchProviderId } from "../tools/web/types.js";
import { DEFAULT_EXA_SEARCH_TYPE } from "../tools/web/types.js";
import type { CustomProviderDef } from "../llm/custom-providers.js";

export type ProviderCategory = "local" | "free-cloud" | "paid-cloud";

export const endpointProviders: readonly ProviderId[] = [
  "modal",
  "lightning",
  "tokenrouter",
  "tokenharbor",
  "grok",
  "mistral",
  "hinoki",
  "river",
  "sarvam",
  "constellation",
  "refuseless",
  "unrestricted",
  "unaligned",
  "respan",
  "silkcompute",
  "subq",
  "opencode-go",
  ...gatewayIds,
];

export function providerUsesEndpoints(provider: ProviderId): boolean {
  if (endpointProviders.includes(provider)) return true;
  return isCustomProviderIdSync(provider);
}

export const providerCategory: Record<ProviderId, ProviderCategory> = {
  free: "free-cloud",
  gemini: "free-cloud",
  openrouter: "free-cloud",
  nvidia: "free-cloud",
  ollama: "local",
  openai: "paid-cloud",
  anthropic: "paid-cloud",
  grok: "paid-cloud",
  mistral: "paid-cloud",
  hinoki: "paid-cloud",
  river: "paid-cloud",
  sarvam: "paid-cloud",
  agentrouter: "paid-cloud",
  constellation: "paid-cloud",
  "aws-mantle": "paid-cloud",
  bynara: "free-cloud",
  "qwen-cloud": "paid-cloud",
  modal: "paid-cloud",
  lightning: "paid-cloud",
  tokenrouter: "paid-cloud",
  meta: "paid-cloud",
  fireworks: "paid-cloud",
  hetzner: "free-cloud",
  orcarouter: "paid-cloud",
  "merge-gateway": "paid-cloud",
  explabs: "paid-cloud",
  vercel: "paid-cloud",
  deepseek: "paid-cloud",
  kimi: "paid-cloud",
  mimo: "paid-cloud",
  glm: "paid-cloud",
  minimax: "paid-cloud",
  freebuff: "free-cloud",
  cline: "free-cloud",
  codex: "free-cloud",
  copilot: "free-cloud",
  kiro: "free-cloud",
  omnirush: "free-cloud",
  tokenharbor: "paid-cloud",
  qoder: "free-cloud",
  refuseless: "paid-cloud",
  unrestricted: "paid-cloud",
  unaligned: "paid-cloud",
  respan: "paid-cloud",
  silkcompute: "paid-cloud",
  subq: "paid-cloud",
  antigravity: "free-cloud",
  supergrok: "free-cloud",
  "opencode-go": "paid-cloud",
  ...mapGateways(() => "paid-cloud" as const),
};

export function resolveProviderCategory(provider: ProviderId): ProviderCategory {
  return providerCategory[provider] ?? "paid-cloud";
}

import { setCustomDefaultModelResolver, setCustomProviderInfoResolver, setCustomProviderResolver, setEnvVarResolver } from "../llm/provider.js";
import { setCustomDefinitionResolver } from "../llm/custom-profile-resolver.js";
import { ClaiConfig, findCustomProviderDefSync, getConfig, knownProviderId, store, updateConfig } from "./config/endpoints.js";
export { getDefaultIdentity, getProviderModel, hasExplicitConfigKey, setActiveSearchProvider, setDefaultIdentity, setDefaultProvider, setExaSearchType, setProviderModel, setThinking } from "./config/settings.js";
export { MAX_PROVIDER_ENDPOINTS, appendProviderEndpoint, getActiveProviderEndpoint, getProviderEndpoints, isHackerOrchestrationFeatureEnabled, setActiveProviderEndpoint, setProviderEndpointDisabled, setProviderEndpoints } from "./config/endpoints.js";
export { findCustomProviderDefSync, getConfig, knownProviderId, updateConfig };
export {
  clearSubagentModelChain,
  getSubagentModelChain,
  MAX_SUBAGENT_MODELS,
  setSubagentModelChain,
} from "./config/subagent-models.js";
export type {
  ClaiConfig,
  LearnedRouteEntry,
  LearnedVisionEntry,
  ProviderEndpoints,
  SubagentModelConfig,
  SubagentModelEntry,
} from "./config/endpoints.js";
setCustomProviderResolver((id: string): boolean => {
  const list = getConfig().customProviders ?? [];
  return list.some((d) => d.id === id);
});
setEnvVarResolver((provider) => {
  const def = findCustomProviderDefSync(provider);
  return def?.keyEnv ?? def?.profile?.keyEnv ?? def?.envVar;
});
setCustomDefaultModelResolver((provider) => findCustomProviderDefSync(provider)?.defaultModel);
setCustomDefinitionResolver(findCustomProviderDefSync);
setCustomProviderInfoResolver((provider) => {
  const def = findCustomProviderDefSync(provider);
  if (!def) return undefined;
  const keyEnv = def.keyEnv ?? def.profile?.keyEnv ?? def.envVar;
  const env = keyEnv ? `\nENVIRONMENT VARIABLE\n  ${keyEnv}  API key (used when nothing is stored)\n` : "";
  const protocol = def.api === "anthropic-messages" ? "Anthropic Messages (/messages)"
    : def.api === "responses" ? "OpenAI Responses (/responses)" : "OpenAI Chat Completions (/chat/completions)";
  return `${def.displayName} — custom ${protocol}

CONFIGURATION
  id:            ${def.id}
  base URL:      ${def.baseUrl}
  default model: ${def.defaultModel}${env}

MANAGING KEYS
  clai set ${def.id} <key>       add an API key (up to 10, rotated on failure)
  clai set ${def.id} <key2>      add another; the last that worked is sticky
  /set ${def.id}                 multi-key editor
  clai unset ${def.id}           remove every stored key

Use /model refresh to reload ${def.baseUrl}/models, or /model <id> if
this endpoint does not publish a catalog. Use /effort for reasoning controls.`;
});


export function getCustomProviders(): CustomProviderDef[] {
  const list = getConfig().customProviders ?? [];
  return list.map((d) => ({ ...d }));
}

export function isCustomProviderIdSync(id: string | ProviderId): boolean {
  const list = getConfig().customProviders ?? [];
  return list.some((d) => d.id === id);
}

export function addCustomProvider(def: CustomProviderDef): CustomProviderDef {
  const current = getConfig().customProviders ?? [];
  if (current.some((d) => d.id === def.id)) {
    throw new Error(`custom provider "${def.id}" already exists`);
  }
  updateConfig({ customProviders: [...current, def] });
  return def;
}

export function removeCustomProvider(id: string): boolean {
  const current = getConfig().customProviders ?? [];
  const next = current.filter((d) => d.id !== id);
  if (next.length === current.length) return false;
  updateConfig({ customProviders: next });
  return true;
}

export function getConfigPath(): string {
  return store.path;
}

export function getActiveSearchProvider(): SearchProviderId {
  return getConfig().activeSearchProvider;
}

export function getExaSearchType(): ExaSearchType {
  return getConfig().exaSearchType ?? DEFAULT_EXA_SEARCH_TYPE;
}

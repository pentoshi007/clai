import {
  getActiveProviderEndpoint,
  getCustomProviders,
  providerUsesEndpoints,
  resolveProviderCategory,
} from "../../store/config.js";
import {
  getProviderKeys,
  getProviderSecret,
  type ProviderKeySlot,
} from "../../store/keys.js";
import type { ProviderId } from "../../types.js";
import { agentrouterProvider } from "../agentrouter.js";
import { antigravityProvider } from "../antigravity/antigravity.js";
import { anthropicProvider } from "../anthropic.js";
import { grokProvider } from "../grok.js";
import { mistralProvider } from "../mistral.js";
import { hinokiProvider } from "../hinoki.js";
import { riverProvider } from "../river.js";
import { sarvamProvider } from "../sarvam.js";
import { mantleProvider } from "../aws-mantle.js";
import { bynaraProvider } from "../bynara.js";
import { constellationProvider } from "../constellation.js";
import { getCustomProviderSync } from "../custom-providers.js";
import { explabsProvider } from "../explabs.js";
import { fireworksProvider } from "../fireworks.js";
import { freeProvider } from "../free.js";
import { freebuffProvider } from "../freebuff.js";
import { geminiProvider } from "../gemini.js";
import { hetznerProvider } from "../hetzner.js";
import { lightningProvider } from "../lightning.js";
import { mergeGatewayProvider } from "../merge-gateway.js";
import { metaProvider } from "../meta.js";
import { modalProvider } from "../modal.js";
import { nvidiaProvider } from "../nvidia.js";
import { ollamaProvider } from "../ollama.js";
import { openaiProvider } from "../openai.js";
import { openrouterProvider } from "../openrouter.js";
import { orcarouterProvider } from "../orcarouter.js";
import type { LlmProvider, ProviderAuth } from "../provider.js";
import { qwenCloudProvider } from "../qwen-cloud.js";
import { tokenrouterProvider } from "../tokenrouter.js";
import { vercelProvider } from "../vercel.js";
import { deepseekProvider } from "../deepseek.js";
import { kimiProvider } from "../kimi.js";
import { mimoProvider } from "../mimo.js";
import { glmProvider } from "../glm.js";
import { minimaxProvider } from "../minimax.js";
import { clineProvider } from "../cline.js";
import { qoderProvider } from "../qoder/qoder.js";
import { supergrokProvider } from "../supergrok/supergrok.js";
import { codexProvider } from "../codex.js";
import { copilotProvider } from "../copilot.js";
import { kiroProvider } from "../kiro.js";
import { omnirushProvider } from "../omnirush.js";
import { tokenharborProvider } from "../tokenharbor.js";
import { refuselessProvider } from "../refuseless.js";
import { respanProvider } from "../respan.js";
import { silkcomputeProvider } from "../silkcompute.js";
import { subqProvider } from "../subq.js";
import { unalignedProvider } from "../unaligned.js";
import { unrestrictedProvider } from "../unrestricted.js";
import { opencodeGoProvider } from "../opencode-go.js";
import { gatewayIds, mapGateways } from "../gateways/registry.js";
import { createGatewayProvider } from "../gateways/provider.js";

export const providers: Record<ProviderId, LlmProvider> = {
  free: freeProvider,
  freebuff: freebuffProvider,
  gemini: geminiProvider,
  openrouter: openrouterProvider,
  openai: openaiProvider,
  anthropic: anthropicProvider,
  grok: grokProvider,
  mistral: mistralProvider,
  hinoki: hinokiProvider,
  river: riverProvider,
  sarvam: sarvamProvider,
  nvidia: nvidiaProvider,
  agentrouter: agentrouterProvider,
  constellation: constellationProvider,
  "aws-mantle": mantleProvider,
  ollama: ollamaProvider,
  bynara: bynaraProvider,
  "qwen-cloud": qwenCloudProvider,
  modal: modalProvider,
  lightning: lightningProvider,
  tokenrouter: tokenrouterProvider,
  meta: metaProvider,
  fireworks: fireworksProvider,
  hetzner: hetznerProvider,
  orcarouter: orcarouterProvider,
  "merge-gateway": mergeGatewayProvider,
  explabs: explabsProvider,
  vercel: vercelProvider,
  deepseek: deepseekProvider,
  kimi: kimiProvider,
  mimo: mimoProvider,
  glm: glmProvider,
  minimax: minimaxProvider,
  cline: clineProvider,
  codex: codexProvider,
  copilot: copilotProvider,
  kiro: kiroProvider,
  omnirush: omnirushProvider,
  tokenharbor: tokenharborProvider,
  qoder: qoderProvider,
  refuseless: refuselessProvider,
  unrestricted: unrestrictedProvider,
  unaligned: unalignedProvider,
  respan: respanProvider,
  silkcompute: silkcomputeProvider,
  subq: subqProvider,
  antigravity: antigravityProvider,
  supergrok: supergrokProvider,
  "opencode-go": opencodeGoProvider,
  ...mapGateways(createGatewayProvider),
};

const fallbackOrder: ProviderId[] = [
  "free",
  "nvidia",
  "gemini",
  "openrouter",
  "agentrouter",
  "constellation",
  "bynara",
  "openai",
  "anthropic",
  "grok",
  "mistral",
  "hinoki",
  "river",
  "sarvam",
  "aws-mantle",
  "ollama",
  "qwen-cloud",
  "modal",
  "lightning",
  "tokenrouter",
  "meta",
  "fireworks",
  "hetzner",
  "orcarouter",
  "merge-gateway",
  "explabs",
  "vercel",
  "deepseek",
  "kimi",
  "mimo",
  "glm",
  "minimax",
  "cline",
  "codex",
  "copilot",
  "kiro",
  "omnirush",
  "tokenharbor",
  "qoder",
  "refuseless",
  "unrestricted",
  "unaligned",
  "respan",
  "silkcompute",
  "subq",
  "antigravity",
  "supergrok",
  "opencode-go",
  ...gatewayIds,
];

function allFallbackIds(): ProviderId[] {
  const custom = getCustomProviders().map((d) => d.id as ProviderId);
  return [...fallbackOrder, ...custom];
}

export async function requestedRealKeyCount(
  provider: ProviderId,
): Promise<number> {
  // Ollama's "key" is a local host URL, and `free` has no credential at all —
  if (provider === "ollama" || provider === "free") return 0;
  const multi = await getProviderKeys(provider);
  return multi.keys.filter((key) => key.value && !key.disabled).length;
}

export function buildFallbackChain(
  requested: ProviderId,
  freeOnly: boolean,
  enabled = false,
  preferAlternates = false,
): ProviderId[] {
  if (!enabled) return [requested];
  const order = allFallbackIds();
  const filtered = freeOnly
    ? order.filter(
        (provider) =>
          provider === requested ||
          resolveProviderCategory(provider) !== "paid-cloud",
      )
    : order;
  const alternates = filtered.filter((provider) => provider !== requested);
  return preferAlternates
    ? [...alternates, requested]
    : [requested, ...alternates];
}

export function getProvider(provider: ProviderId): LlmProvider {
  const builtin = providers[provider];
  if (builtin) return builtin;
  const custom = getCustomProviderSync(provider as string);
  if (custom) return custom;
  return providers.nvidia;
}

export async function providerAuth(
  provider: ProviderId,
): Promise<ProviderAuth> {
  const secret = await getProviderSecret(provider);
  if (provider === "ollama") {
    return { baseUrl: secret.value };
  }
  if (providerUsesEndpoints(provider)) {
    const baseUrl = getActiveProviderEndpoint(provider);
    return { apiKey: secret.value, ...(baseUrl ? { baseUrl } : {}) };
  }
  return { apiKey: secret.value };
}

export function authForSlot(
  providerId: ProviderId,
  value: string | undefined,
  slot?: Pick<ProviderKeySlot, "refreshToken" | "expiresAt" | "authMethod">,
): ProviderAuth {
  const credential = {
    apiKey: value,
    ...(slot?.refreshToken ? { refreshToken: slot.refreshToken } : {}),
    ...(slot?.expiresAt !== undefined ? { expiresAt: slot.expiresAt } : {}),
    ...(slot?.authMethod ? { authMethod: slot.authMethod } : {}),
  };
  if (providerId === "ollama") {
    return { baseUrl: value };
  }
  if (providerUsesEndpoints(providerId)) {
    const baseUrl = getActiveProviderEndpoint(providerId);
    return { ...credential, ...(baseUrl ? { baseUrl } : {}) };
  }
  return credential;
}

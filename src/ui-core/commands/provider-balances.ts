import { getProviderSecret } from "../../store/keys.js";
import type { ProviderId } from "../../types.js";
import { fetchAntigravityUsage } from "../../llm/antigravity/antigravity-usage.js";
import { fetchCodexUsage } from "../../llm/codex-usage.js";
import { fetchKiroUsageLimits } from "../../llm/kiro.js";
import { kiroBalanceFromLimits, type ProviderBalance } from "../../llm/provider-balance.js";
import type { ProviderAuth } from "../../llm/provider.js";
import { fetchSupergrokUsage } from "../../llm/supergrok/supergrok-usage.js";

type SelectAccount = (accountId: string) => void;

interface BalanceSource {
  readonly title: string;
  readonly fetch: (auth: ProviderAuth, selectAccount: SelectAccount) => Promise<ProviderBalance>;
}

const BALANCE_SOURCES: Partial<Record<ProviderId, BalanceSource>> = {
  kiro: { title: "Kiro AI", fetch: async (auth) => kiroBalanceFromLimits(await fetchKiroUsageLimits(auth)) },
  codex: { title: "ChatGPT subscription", fetch: (auth, selectAccount) => fetchCodexUsage(auth, selectAccount) },
  antigravity: { title: "Google Antigravity", fetch: (auth, selectAccount) => fetchAntigravityUsage(auth, selectAccount) },
  supergrok: { title: "Grok subscription", fetch: (auth, selectAccount) => fetchSupergrokUsage(auth, selectAccount) },
};

export function balanceTitle(provider: ProviderId): string | undefined {
  return BALANCE_SOURCES[provider]?.title;
}

export function balanceFetcher(provider: ProviderId): ((selectAccount: SelectAccount) => Promise<ProviderBalance | undefined>) | undefined {
  const source = BALANCE_SOURCES[provider];
  if (!source) return undefined;
  return async (selectAccount) => {
    const secret = await getProviderSecret(provider);
    return secret.value ? source.fetch({ apiKey: secret.value }, selectAccount) : undefined;
  };
}

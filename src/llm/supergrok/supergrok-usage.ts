import { asRecord } from "../catalog-facts.js";
import { readJson } from "../http.js";
import type { ProviderAuth } from "../provider.js";
import type { BalanceBreakdown, BalanceDetail, ProviderBalance } from "../provider-balance.js";
import { textValue } from "./supergrok-credential.js";
import { withSupergrokCredential } from "./supergrok-session.js";
import { SUPERGROK_BASE_URL, supergrokRequestHeaders } from "./supergrok-transport.js";

const USAGE_TIMEOUT_MS = 15_000;
const CENTS_PER_DOLLAR = 100;

type BillingConfig = Readonly<Record<string, unknown>>;

interface QuotaWindow {
  readonly label: string;
  readonly usedPercent: number;
  readonly reported: boolean;
  readonly resetsAt?: number | undefined;
}

export interface SupergrokUsagePayloads {
  readonly credits: unknown;
  readonly billing?: unknown;
  readonly user?: unknown;
}

function amount(value: unknown): number | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const result = Number(value);
  return Number.isFinite(result) && result >= 0 ? result : undefined;
}

function cents(value: unknown): number | undefined {
  const record = asRecord(value);
  return record && (amount(record.val) ?? 0);
}

function timestamp(value: unknown): number | undefined {
  const time = Date.parse(textValue(value) ?? "");
  return Number.isFinite(time) ? time : undefined;
}

function percent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function billingConfig(payload: unknown): BillingConfig | undefined {
  return asRecord(asRecord(payload)?.config);
}

function periodLabel(type: unknown): string {
  const text = textValue(type)?.toUpperCase() ?? "";
  if (text.includes("WEEK")) return "Weekly limit";
  if (text.includes("MONTH")) return "Monthly limit";
  return "Plan limit";
}

function creditWindow(config: BillingConfig | undefined): QuotaWindow | undefined {
  const period = asRecord(config?.currentPeriod);
  const used = amount(config?.creditUsagePercent);
  const resetsAt = timestamp(period?.end);
  if (used === undefined && (resetsAt === undefined || resetsAt <= Date.now())) return undefined;
  return { label: periodLabel(period?.type), usedPercent: percent(used ?? 0), reported: used !== undefined, resetsAt };
}

function includedWindow(config: BillingConfig | undefined): QuotaWindow | undefined {
  const limit = cents(config?.monthlyLimit);
  const used = cents(config?.used) ?? 0;
  if (!limit) return undefined;
  return { label: "Monthly limit", usedPercent: percent((used / limit) * 100), reported: true, resetsAt: timestamp(config?.billingPeriodEnd) };
}

function windowBreakdown({ label, usedPercent, resetsAt }: QuotaWindow): BalanceBreakdown {
  return { label, used: usedPercent, limit: 100, overages: 0, unit: "percent", nextResetAt: resetsAt };
}

function productDetails(config: BillingConfig | undefined): BalanceDetail[] {
  if (!Array.isArray(config?.productUsage)) return [];
  return config.productUsage.flatMap((value) => {
    const row = asRecord(value);
    const product = textValue(row?.product);
    if (!row || !product) return [];
    const label = product.replace(/([a-z])([A-Z])/g, "$1 $2");
    return [{ label: `${label} usage`, value: `${percent(amount(row.usagePercent) ?? 0)}% of the plan limit` }];
  });
}

export function supergrokBalanceFromUsage(
  { credits, billing, user }: SupergrokUsagePayloads,
  account: { readonly accountId?: string | undefined; readonly email?: string | undefined } = {},
): ProviderBalance {
  const creditConfig = billingConfig(credits);
  const config = billingConfig(billing);
  const profile = asRecord(user);
  const current = creditWindow(creditConfig);
  const quota = current?.reported ? current : includedWindow(config) ?? includedWindow(creditConfig) ?? current;
  if (!quota) throw new Error("Grok returned no subscription usage details.");
  const payAsYouGoCap = cents(creditConfig?.onDemandCap) ?? cents(config?.onDemandCap) ?? 0;
  const payAsYouGoUsed = cents(creditConfig?.onDemandUsed) ?? cents(config?.onDemandUsed) ?? 0;
  const prepaid = cents(creditConfig?.prepaidBalance) ?? cents(config?.prepaidBalance) ?? 0;
  const breakdowns = [windowBreakdown(quota)];
  if (payAsYouGoCap > 0) {
    breakdowns.push({ label: "Pay as you go (USD)", used: payAsYouGoUsed / CENTS_PER_DOLLAR, limit: payAsYouGoCap / CENTS_PER_DOLLAR, overages: 0 });
  }
  return {
    provider: "supergrok",
    accountId: account.accountId,
    accountEmail: textValue(profile?.email) ?? account.email,
    plan: textValue(profile?.subscriptionTier) ?? textValue(asRecord(credits)?.subscription_tier),
    details: productDetails(creditConfig),
    breakdowns,
    credits: prepaid > 0 ? { remaining: prepaid / CENTS_PER_DOLLAR, unlimited: false, available: true, label: "USD prepaid" } : undefined,
    limitReached: quota.usedPercent >= 100 && payAsYouGoUsed >= payAsYouGoCap && prepaid === 0,
    fetchedAt: Date.now(),
  };
}

async function fetchUsageJson(accessToken: string, path: string): Promise<unknown> {
  const signal = AbortSignal.timeout(USAGE_TIMEOUT_MS);
  const response = await fetch(`${SUPERGROK_BASE_URL}/${path}`, {
    headers: supergrokRequestHeaders(accessToken),
    redirect: "error",
    signal,
  });
  return readJson<unknown>(response, signal);
}

export async function fetchSupergrokUsage(auth: ProviderAuth, selectAccount?: (id: string) => void): Promise<ProviderBalance> {
  return withSupergrokCredential(auth, async ({ accessToken, accountId, email }) => {
    if (accountId) selectAccount?.(accountId);
    const [credits, user] = await Promise.all([
      fetchUsageJson(accessToken, "billing?format=credits"),
      fetchUsageJson(accessToken, "user?include=subscription").catch(() => undefined),
    ]);
    const billing = creditWindow(billingConfig(credits))?.reported ? undefined : await fetchUsageJson(accessToken, "billing");
    return supergrokBalanceFromUsage({ credits, billing, user }, { accountId, email });
  });
}

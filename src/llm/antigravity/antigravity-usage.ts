import { createHash } from "node:crypto";
import type { ProviderAuth } from "../provider.js";
import type {
  BalanceBreakdown,
  BalanceDetail,
  ProviderBalance,
} from "../provider-balance.js";
import { withAntigravityCredential } from "./antigravity-auth.js";
import { fetchAntigravityUserInfo } from "./antigravity-oauth.js";
import {
  loadAntigravityAccount,
  type AntigravityAccount,
  type AntigravityAvailableCredit,
} from "./antigravity.js";
import { antigravityRpcJson } from "./antigravity-wire.js";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function fractionPercent(remainingFraction: unknown): number | undefined {
  if (typeof remainingFraction !== "number" || !Number.isFinite(remainingFraction)) {
    return undefined;
  }
  const clamped = Math.min(1, Math.max(0, remainingFraction));
  return (1 - clamped) * 100;
}

function resetAt(value: unknown): number | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function bankedResetCount(value: unknown): number | undefined {
  if (!Array.isArray(value)) return undefined;
  let total = 0;
  let found = false;
  for (const entry of value) {
    const record = asRecord(entry);
    if (!record) continue;
    const count = record.remainingCount;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
      continue;
    }
    total += count;
    found = true;
  }
  return found ? total : undefined;
}

function bucketBreakdown(
  bucket: Record<string, unknown>,
  groupLabel?: string,
  description?: string,
): BalanceBreakdown | undefined {
  const used = fractionPercent(bucket.remainingFraction);
  if (used === undefined) return undefined;
  const bucketLabel =
    stringValue(bucket.displayName) ?? stringValue(bucket.bucketId) ?? "Quota";
  const label = groupLabel ? `${groupLabel} · ${bucketLabel}` : bucketLabel;
  const nextResetAt = resetAt(bucket.resetTime);
  return {
    label,
    used,
    limit: 100,
    overages: 0,
    unit: "percent",
    ...(nextResetAt !== undefined ? { nextResetAt } : {}),
    ...(description ? { description } : {}),
  };
}

export interface AntigravityBalanceAccount {
  readonly email?: string | undefined;
  readonly name?: string | undefined;
  readonly accountId?: string | undefined;
  readonly region?: string | undefined;
  readonly project?: string | undefined;
  readonly plan?: string | undefined;
  readonly planId?: string | undefined;
  readonly availableCredits?: readonly AntigravityAvailableCredit[] | undefined;
  readonly isWorkspaceUser?: boolean | undefined;
  readonly gcpManaged?: boolean | undefined;
}

function creditLabel(
  credits: readonly AntigravityAvailableCredit[],
): string | undefined {
  const parts: string[] = [];
  for (const credit of credits) {
    const qualifiers: string[] = [];
    if (credit.creditAmount) qualifiers.push(`${credit.creditAmount} available`);
    if (credit.minimumCreditAmountForUsage) {
      qualifiers.push(`min ${credit.minimumCreditAmountForUsage}`);
    }
    const kind = credit.creditType ?? (qualifiers.length ? "Credits" : undefined);
    if (!kind) continue;
    parts.push(qualifiers.length ? `${kind} (${qualifiers.join(", ")})` : kind);
  }
  return parts.length ? parts.join(", ") : undefined;
}

export function antigravityBalanceFromQuota(
  payload: unknown,
  account: AntigravityBalanceAccount = {},
): ProviderBalance {
  const record = asRecord(payload);
  if (!record) throw new Error("Invalid Antigravity quota response");
  const breakdowns: BalanceBreakdown[] = [];
  const groups = Array.isArray(record.groups) ? record.groups : [];
  for (const group of groups) {
    const groupRecord = asRecord(group);
    if (!groupRecord) continue;
    const groupLabel = stringValue(groupRecord.displayName);
    const groupDescription = stringValue(groupRecord.description);
    const buckets = Array.isArray(groupRecord.buckets) ? groupRecord.buckets : [];
    let described = false;
    for (const bucket of buckets) {
      const bucketRecord = asRecord(bucket);
      if (!bucketRecord) continue;
      const description = described ? undefined : groupDescription;
      const breakdown = bucketBreakdown(bucketRecord, groupLabel, description);
      if (!breakdown) continue;
      breakdowns.push(breakdown);
      described = true;
    }
  }
  if (breakdowns.length === 0 && Array.isArray(record.buckets)) {
    for (const bucket of record.buckets) {
      const bucketRecord = asRecord(bucket);
      if (!bucketRecord) continue;
      const breakdown = bucketBreakdown(bucketRecord);
      if (breakdown) breakdowns.push(breakdown);
    }
  }
  if (breakdowns.length === 0) {
    throw new Error("Antigravity quota response contains no quota buckets");
  }
  const resetTimes = breakdowns
    .map((breakdown) => breakdown.nextResetAt)
    .filter((value): value is number => value !== undefined);
  const nextResetAt = resetTimes.length ? Math.min(...resetTimes) : undefined;
  const details: BalanceDetail[] = [];
  if (account.name) details.push({ label: "account name", value: account.name });
  if (account.accountId) {
    details.push({ label: "account id", value: `\`${account.accountId}\`` });
  }
  if (account.planId) details.push({ label: "plan id", value: account.planId });
  if (account.region) details.push({ label: "region", value: account.region });
  if (account.project) details.push({ label: "project", value: account.project });
  if (account.isWorkspaceUser) {
    details.push({ label: "workspace user", value: "yes" });
  }
  if (account.gcpManaged) details.push({ label: "gcp managed", value: "yes" });
  const availableCredits = account.availableCredits?.length
    ? account.availableCredits
    : undefined;
  const creditsLabel = availableCredits ? creditLabel(availableCredits) : undefined;
  const credits = availableCredits
    ? {
        unlimited: false,
        available: true,
        ...(creditsLabel ? { label: creditsLabel } : {}),
      }
    : undefined;
  const resetsRemaining = bankedResetCount(record.bankedResets);
  const identity = account.accountId ?? account.email ?? account.project;
  return {
    provider: "antigravity",
    ...(identity ? { accountId: identity } : {}),
    ...(account.email ? { accountEmail: account.email } : {}),
    ...(account.plan ? { plan: account.plan } : {}),
    ...(details.length ? { details } : {}),
    breakdowns,
    ...(resetsRemaining !== undefined ? { resetsRemaining } : {}),
    ...(credits ? { credits } : {}),
    ...(nextResetAt !== undefined ? { nextResetAt } : {}),
    fetchedAt: Date.now(),
  };
}

interface AntigravityUsageIdentity extends AntigravityBalanceAccount {
  readonly account: AntigravityAccount;
}

const identityCache = new Map<string, Promise<AntigravityUsageIdentity>>();
const MAX_IDENTITY_CACHE = 32;

export function resetAntigravityUsageCache(): void {
  identityCache.clear();
}

function identityCacheKey(accessToken: string, authMethod: string): string {
  return createHash("sha256").update(`${authMethod}:${accessToken}`).digest("hex");
}

async function fetchAntigravityUsageIdentity(
  accessToken: string,
  authMethod: string,
): Promise<AntigravityUsageIdentity> {
  const profile = await fetchAntigravityUserInfo(accessToken).catch(
    () => undefined,
  );
  const account = await loadAntigravityAccount(accessToken, authMethod);
  const userInfo = await antigravityRpcJson<unknown>(
    accessToken,
    "fetchUserInfo",
    account.project ? { project: account.project } : {},
    { authMethod },
  ).catch(() => undefined);
  const email = profile?.email ?? account.accountEmail;
  const plan = account.paidTierName ?? account.tierName;
  const planId = account.paidTierId ?? account.tierId;
  const region = stringValue(asRecord(userInfo)?.regionCode);
  return {
    account,
    project: account.project,
    ...(profile?.id ? { accountId: profile.id } : {}),
    ...(email ? { email } : {}),
    ...(profile?.name ? { name: profile.name } : {}),
    ...(region ? { region } : {}),
    ...(plan ? { plan } : {}),
    ...(planId ? { planId } : {}),
    ...(account.availableCredits?.length
      ? { availableCredits: account.availableCredits }
      : {}),
    ...(account.isWorkspaceUser ? { isWorkspaceUser: true } : {}),
    ...(account.gcpManaged ? { gcpManaged: true } : {}),
  };
}

function loadAntigravityUsageIdentity(
  accessToken: string,
  authMethod: string,
): Promise<AntigravityUsageIdentity> {
  const key = identityCacheKey(accessToken, authMethod);
  const cached = identityCache.get(key);
  if (cached) return cached;
  const task = fetchAntigravityUsageIdentity(accessToken, authMethod);
  identityCache.set(key, task);
  while (identityCache.size > MAX_IDENTITY_CACHE) {
    identityCache.delete(identityCache.keys().next().value!);
  }
  task.catch(() => {
    if (identityCache.get(key) === task) identityCache.delete(key);
  });
  return task;
}

export async function fetchAntigravityUsage(
  auth: ProviderAuth,
  selectAccount?: (id: string) => void,
): Promise<ProviderBalance> {
  return withAntigravityCredential(auth, async (credential) => {
    const identity = await loadAntigravityUsageIdentity(
      credential.accessToken,
      credential.authMethod,
    );
    const accountKey = identity.accountId ?? identity.email ?? identity.account.project;
    if (accountKey) selectAccount?.(accountKey);
    const payload = await antigravityRpcJson<unknown>(
      credential.accessToken,
      "retrieveUserQuotaSummary",
      identity.account.project ? { project: identity.account.project } : {},
      { authMethod: credential.authMethod },
    );
    return antigravityBalanceFromQuota(payload, identity);
  });
}

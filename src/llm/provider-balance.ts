import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getDataDir } from "../store/paths.js";
import type { ProviderId } from "../types.js";
import type { KiroUsageLimits } from "./kiro-auth.js";

export interface BalanceDetail {
  readonly label: string;
  readonly value: string;
}

export interface BalanceBreakdown {
  readonly label: string;
  readonly used: number;
  readonly limit: number;
  readonly overages: number;
  readonly currency?: string | undefined;
  readonly unit?: "percent" | undefined;
  readonly nextResetAt?: number | undefined;
  readonly description?: string | undefined;
}

export interface BalanceAdditionalCredit {
  readonly label: string;
  readonly kind: "bonus" | "trial" | "addon";
  readonly used: number;
  readonly limit: number;
  readonly expiresAt?: number | undefined;
  readonly description?: string | undefined;
}

export interface ProviderBalance {
  readonly provider: ProviderId;
  readonly plan?: string | undefined;
  readonly breakdowns: readonly BalanceBreakdown[];
  readonly additionalCredits?: readonly BalanceAdditionalCredit[] | undefined;
  readonly overageStatus?: string | undefined;
  readonly nextResetAt?: number | undefined;
  readonly fetchedAt: number;
  readonly accountId?: string | undefined;
  readonly accountEmail?: string | undefined;
  readonly details?: readonly BalanceDetail[] | undefined;
  readonly resetsRemaining?: number | undefined;
  readonly credits?: {
    readonly remaining?: number | undefined;
    readonly unlimited: boolean;
    readonly available: boolean;
    readonly label?: string | undefined;
  } | undefined;
  readonly limitReached?: boolean | undefined;
}

export type BalanceState = "idle" | "loading" | "ready" | "error";

export interface BalanceSnapshot {
  readonly state: BalanceState;
  readonly balance?: ProviderBalance | undefined;
}

const CACHE_DIR = getDataDir();
const CACHE_PATH = join(CACHE_DIR, "provider-balance.json");

export const PROVIDER_BALANCE_REFRESH_MS = 60_000;

type Listener = () => void;

interface BalancePoll {
  timer: ReturnType<typeof setInterval>;
  subscribers: number;
}

const listeners = new Set<Listener>();
const states = new Map<ProviderId, BalanceSnapshot>();
const polls = new Map<ProviderId, BalancePoll>();
const ACCOUNT_SCOPED_BALANCES: ReadonlySet<ProviderId> = new Set<ProviderId>(["codex", "supergrok"]);
let cacheLoaded = false;

function isAccountScoped(provider: string): boolean {
  return ACCOUNT_SCOPED_BALANCES.has(provider as ProviderId);
}

function loadCache(): void {
  if (cacheLoaded) return;
  cacheLoaded = true;
  try {
    const raw = JSON.parse(readFileSync(CACHE_PATH, "utf8")) as Record<string, ProviderBalance>;
    for (const [provider, balance] of Object.entries(raw)) {
      if (!isAccountScoped(provider) && balance && Array.isArray(balance.breakdowns)) {
        states.set(provider as ProviderId, { state: "ready", balance });
      }
    }
  } catch {}
}

function persistCache(): void {
  try {
    const out: Record<string, ProviderBalance> = {};
    for (const [, snapshot] of states) {
      if (snapshot.balance && !isAccountScoped(snapshot.balance.provider)) out[snapshot.balance.provider] = snapshot.balance;
    }
    if (Object.keys(out).length === 0) return;
    mkdirSync(CACHE_DIR, { recursive: true });
    writeFileSync(CACHE_PATH, JSON.stringify(out), "utf8");
  } catch {}
}

function notify(): void {
  for (const listener of [...listeners]) listener();
}

function setState(provider: ProviderId, snapshot: BalanceSnapshot): void {
  states.set(provider, snapshot);
  notify();
}

export function subscribeProviderBalances(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getProviderBalanceSnapshot(provider: ProviderId): BalanceSnapshot {
  loadCache();
  return states.get(provider) ?? { state: "idle" };
}

function retainPoll(provider: ProviderId, poll: BalancePoll): () => void {
  poll.subscribers += 1;
  let released = false;
  return () => {
    if (released || polls.get(provider) !== poll) return;
    released = true;
    poll.subscribers -= 1;
    if (poll.subscribers > 0) return;
    clearInterval(poll.timer);
    polls.delete(provider);
    if (isAccountScoped(provider)) states.delete(provider);
  };
}

function kiroEpochSecondsToMs(seconds: number | undefined): number | undefined {
  return seconds !== undefined && seconds > 0 ? seconds * 1000 : undefined;
}

function isActiveKiroCredit(status: string | undefined, expiresAtMs: number | undefined, limit: number, now: number): boolean {
  if (limit <= 0) return false;
  if (status !== undefined && status.toUpperCase() !== "ACTIVE") return false;
  return expiresAtMs === undefined || expiresAtMs > now;
}

function kiroAdditionalCredits(limits: KiroUsageLimits, now: number): BalanceAdditionalCredit[] {
  const creditBreakdown = limits.breakdowns.length === 1
    ? limits.breakdowns[0]
    : limits.breakdowns.find((b) => b.resourceType === "CREDIT") ?? limits.breakdowns[0];
  if (!creditBreakdown) return [];

  const additional: BalanceAdditionalCredit[] = [];
  for (const bonus of creditBreakdown.bonuses ?? []) {
    const expiresAt = kiroEpochSecondsToMs(bonus.expiresAt);
    if (!isActiveKiroCredit(bonus.status, expiresAt, bonus.usageLimit, now)) continue;
    const label = bonus.displayName?.trim() || bonus.bonusType?.replace(/_/g, " ") || "Bonus";
    additional.push({
      label,
      kind: "bonus",
      used: bonus.currentUsage,
      limit: bonus.usageLimit,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(bonus.description ? { description: bonus.description } : {}),
    });
  }

  const trial = creditBreakdown.freeTrialInfo;
  if (trial) {
    const expiresAt = kiroEpochSecondsToMs(trial.expiresAt);
    if (isActiveKiroCredit(trial.status, expiresAt, trial.usageLimit, now)) {
      additional.push({
        label: "Free trial",
        kind: "trial",
        used: trial.currentUsage,
        limit: trial.usageLimit,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      });
    }
  }

  // Prefer individual add-on entries so expired packs are excluded and per-pack expiries stay visible.
  if (creditBreakdown.addOns && creditBreakdown.addOns.length > 0) {
    for (const addOn of creditBreakdown.addOns) {
      const expiresAt = kiroEpochSecondsToMs(addOn.expiresAt);
      if (!isActiveKiroCredit(undefined, expiresAt, addOn.usageLimit, now)) continue;
      additional.push({
        label: "Add-on credits",
        kind: "addon",
        used: addOn.currentUsage,
        limit: addOn.usageLimit,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      });
    }
  } else if (
    creditBreakdown.addOnTotalUsage !== undefined &&
    creditBreakdown.addOnTotalLimit !== undefined &&
    creditBreakdown.addOnTotalLimit > 0
  ) {
    additional.push({
      label: "Add-on credits",
      kind: "addon",
      used: creditBreakdown.addOnTotalUsage,
      limit: creditBreakdown.addOnTotalLimit,
    });
  }

  return additional;
}

export function kiroBalanceFromLimits(limits: KiroUsageLimits): ProviderBalance {
  const now = Date.now();
  const breakdowns: BalanceBreakdown[] = limits.breakdowns.map((b) => ({
    label: b.displayNamePlural ?? b.displayName ?? (b.resourceType ?? "usage").toLowerCase(),
    used: b.currentUsage,
    limit: b.usageLimit,
    overages: b.currentOverages,
    ...(b.currency ? { currency: b.currency } : {}),
  }));
  const additionalCredits = kiroAdditionalCredits(limits, now);
  return {
    provider: "kiro",
    ...(limits.subscriptionTitle ? { plan: limits.subscriptionTitle } : {}),
    breakdowns,
    ...(additionalCredits.length > 0 ? { additionalCredits } : {}),
    ...(limits.overageStatus ? { overageStatus: limits.overageStatus } : {}),
    ...(limits.nextDateReset && limits.nextDateReset > 0
      ? { nextResetAt: limits.nextDateReset * 1000 }
      : {}),
    fetchedAt: now,
  };
}

export function ensureProviderBalancePolling(
  provider: ProviderId,
  fetcher: (selectAccount: (accountId: string) => void) => Promise<ProviderBalance | undefined>,
  intervalMs = PROVIDER_BALANCE_REFRESH_MS,
): () => void {
  loadCache();
  const current = polls.get(provider);
  if (current) return retainPoll(provider, current);
  const existing = states.get(provider);
  if (!existing || existing.state === "idle") {
    setState(provider, { state: "loading", ...(existing?.balance ? { balance: existing.balance } : {}) });
  }
  let refreshing = false;
  const tick = async (): Promise<void> => {
    if (refreshing) return;
    refreshing = true;
    let accountId: string | undefined;
    let balance: ProviderBalance | undefined;
    try {
      balance = await fetcher((id) => {
        if (polls.get(provider) !== poll) return;
        accountId = id;
        const previous = states.get(provider)?.balance;
        if (previous && previous.accountId !== id) setState(provider, { state: "loading" });
      });
    } catch {
      balance = undefined;
    } finally {
      refreshing = false;
    }
    if (polls.get(provider) !== poll) return;
    if (balance) {
      setState(provider, { state: "ready", balance });
      if (!isAccountScoped(provider)) persistCache();
    } else {
      const previous = states.get(provider)?.balance;
      setState(provider, { state: "error", ...(previous && previous.accountId === accountId ? { balance: previous } : {}) });
    }
  };
  const timer = setInterval(() => void tick(), intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  const poll = { timer, subscribers: 0 };
  polls.set(provider, poll);
  void tick();
  return retainPoll(provider, poll);
}

export function stopProviderBalancePolling(): void {
  for (const poll of polls.values()) clearInterval(poll.timer);
  polls.clear();
  for (const provider of ACCOUNT_SCOPED_BALANCES) states.delete(provider);
}

export function resetProviderBalancesForTesting(): void {
  stopProviderBalancePolling();
  states.clear();
  listeners.clear();
  cacheLoaded = false;
}

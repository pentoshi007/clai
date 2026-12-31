
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { getConfig, getProviderModel } from "../../store/config.js";
import { seedSessionModel } from "../../store/session-model.js";
import { resetResponsesWireStatesForTesting } from "../../llm/wire/responses-first.js";
import {
  clearAllHistory,
  getSession,
  purgeSession,
  upsertSession,
} from "../../store/history.js";
import {
  getActiveSessionWorkspace,
  removeSessionWorkspaceFolder,
} from "../../store/session-workspace.js";
import { safeCwd } from "../../os/cwd.js";
import { clearActiveProjectRoot } from "../../agent/project-root.js";
import { mintSessionId } from "../../app/controllers/session-persistence.js";
import type { CommandInvocation } from "../../app/commands/command.js";
import { identityMeta, type Identity } from "../../identity.js";
import type { Mode } from "../../types.js";
import type { ContextLimitSource } from "../../llm/context-snapshot.js";
import type { AppServices } from "../bootstrap/composition-root.js";
import { usageCacheHitRate } from "../../app/controllers/session-usage-ledger.js";
import { balanceFetcher, balanceTitle } from "./provider-balances.js";
import type { KiroUsageLimits } from "../../llm/kiro-auth.js";
import {
  ensureProviderBalancePolling,
  getProviderBalanceSnapshot,
  kiroBalanceFromLimits,
  subscribeProviderBalances,
  type BalanceSnapshot,
  type ProviderBalance,
} from "../../llm/provider-balance.js";
import { formatSessionUsage, latestMainCacheLabel } from "../rendering/format-usage.js";
import { createUsagePagerSource } from "../rendering/usage-pager-source.js";
import { serializeTranscriptForCompaction } from "../state/transcript-compaction.js";
import { compactionFailureDetail, compactionTokenLabel, conversationItemCount } from "../state/transcript-types.js";

import { notify } from "../notify.js";

function notice(services: AppServices, level: "info" | "warn", text: string): void {
  services.session.notice(level, text);
}

function flash(
  services: AppServices,
  text: string,
  opts: {
    key?: string;
    level?: "info" | "success" | "warn";
    durationMs?: number;
  } = {},
): void {
  notify(services, text, {
    level: opts.level ?? "info",
    durationMs: opts.durationMs ?? 1600,
    ...(opts.key ? { key: opts.key } : {}),
  });
}

export function handleMode(services: AppServices, mode: Mode): void {
  if (services.session.identity === "hacker") return;
  services.session.setMode(mode);
  flash(services, `Mode · ${mode}`, { key: "mode", level: "success" });
}

export async function handleClear(services: AppServices): Promise<void> {
  const purgedId = services.session.sessionId;
  const promptHistory = services.session.promptHistory;
  const purgedWorkspace = getActiveSessionWorkspace()?.folderName;
  const beforeProvider = services.session.getState().provider;
  const beforeModel = services.session.getState().model;

  clearActiveProjectRoot();
  services.plan.clear();
  services.session.subagents.purge();
  services.session.reset({ mintNewId: true });
  const preservedPrompts = services.session.promptHistory.inheritFrom(promptHistory).then(
    () => true,
    () => false,
  );
  resetResponsesWireStatesForTesting();
  if (beforeProvider) {
    services.session.setProvider(beforeProvider);
    if (beforeModel) services.session.setModel(beforeModel);
  }
  services.transcript.reset();
  services.session.setPlanApproved(false);
  flash(services, "Session cleared", { key: "session", level: "success" });
  await services.plan.load(services.session.sessionId).catch(() => undefined);

  if (await preservedPrompts) {
    const outcome = await purgeCurrentSession(purgedId, purgedWorkspace);
    if (outcome === "failed") {
      notice(
        services,
        "warn",
        "cleared this session in memory, but some of its saved copy could not be deleted",
      );
    }
  } else {
    notice(
      services,
      "warn",
      "cleared this session in memory, but kept its saved copy because the prompt history could not be preserved",
    );
  }
  if (!beforeProvider) {
    await inheritLastUsedModel(services);
  }
}

async function purgeCurrentSession(
  sessionId: string,
  workspaceFolder: string | undefined,
): Promise<"purged" | "nothing-to-purge" | "failed"> {
  let removedWorkspace = false;
  let failed = false;
  let purged = false;
  try {
    const first = await purgeSession(sessionId);
    purged = first.deleted;
    removedWorkspace = first.removedWorkspace;
    if (first.deleted && (await getSession(sessionId))) {
      const second = await purgeSession(sessionId);
      removedWorkspace = removedWorkspace || second.removedWorkspace;
      if (await getSession(sessionId)) failed = true;
    } else if (!first.deleted && (await getSession(sessionId))) {
      failed = true;
    }
  } catch {
    failed = true;
  }
  if (!removedWorkspace && workspaceFolder) {
    removeSessionWorkspaceFolder(workspaceFolder);
  }
  if (failed) return "failed";
  return purged ? "purged" : "nothing-to-purge";
}

function sessionIsBusy(services: AppServices): boolean {
  const state = services.session.getState();
  return state.running || state.compacting || state.queued.length > 0 ||
    state.responder.running > 0 || (state.subagents?.running ?? 0) > 0 ||
    (state.subagents?.pendingDelivery ?? 0) > 0;
}

function forkFreshSession(services: AppServices): boolean {
  const freshId = mintSessionId();
  if (!services.requestSessionSwitch(freshId, false, true)) return false;
  flash(services, "Fresh session · previous kept running", {
    key: "session",
    level: "success",
  });
  return true;
}

async function inheritLastUsedModel(services: AppServices): Promise<void> {
  const seeded = await seedSessionModel(services.session.sessionId, {
    provider: undefined,
    model: undefined,
    inheritLastUsed: true,
  }).catch(() => undefined);
  if (!seeded?.provider) return;
  services.session.setProvider(seeded.provider);
  services.session.setModel(seeded.model ?? getProviderModel(seeded.provider));
}

async function resetToFreshSession(
  services: AppServices,
  identity?: Identity,
): Promise<void> {
  const beforeProvider = services.session.getState().provider;
  const beforeModel = services.session.getState().model;
  clearActiveProjectRoot();
  services.plan.clear();
  services.session.reset({
    mintNewId: true,
    ...(identity !== undefined ? { identity } : {}),
  });
  resetResponsesWireStatesForTesting();
  if (beforeProvider) {
    services.session.setProvider(beforeProvider);
    if (beforeModel) services.session.setModel(beforeModel);
  }
  services.transcript.reset();
  await services.plan.load(services.session.sessionId).catch(() => undefined);
  services.session.setPlanApproved(false);
  flash(
    services,
    identity === undefined
      ? "Fresh session"
      : `Fresh ${identityMeta(identity).label} session`,
    { key: "session", level: "success" },
  );
  if (!beforeProvider) {
    await inheritLastUsedModel(services);
  }
}

export async function startFreshSession(
  services: AppServices,
  identity?: Identity,
): Promise<void> {
  await resetToFreshSession(services, identity);
}

export async function handleNew(services: AppServices): Promise<void> {
  if (services.session.canResumeFromHistory()) {
    const previousId = services.session.sessionId;
    void services.session.persistNow().catch(() => {
      notice(services, "warn", `could not save previous session ${previousId}`);
    });
  }
  if ((sessionIsBusy(services) || services.hasOtherViews?.()) && forkFreshSession(services)) {
    return;
  }
  await resetToFreshSession(services);
}


export function handleThink(services: AppServices): void {
  services.transcript.toggleThinkingGlobal();
  const on = services.transcript.getState().expandThinkingGlobal;
  flash(services, on ? "Thinking expanded · ctrl+T" : "Thinking collapsed · ctrl+T", {
    key: "thinking",
  });
}

const CONTEXT_LIMIT_SOURCE_LABELS: Partial<Record<ContextLimitSource, string>> = {
  "session-override": "custom",
  "model-catalog": "provider",
  "model-table": "known model window",
  default: "default",
};

export async function handleContext(services: AppServices): Promise<void> {
  const { messages, tokens } = services.session.estimateContext();
  const state = services.session.getState();
  const legacy = state.contextUsage;
  const snapshot = state.contextSnapshot;
  const formatTokens = (value: number): string => value.toLocaleString("en-US");
  const exact = legacy?.exact === true;
  const providerRatio = snapshot?.precision === "provider-ratio";
  const usedLabel = !legacy || tokens <= 0
    ? "size unknown until the model reports usage"
    : providerRatio
      ? `provider-reported ~${formatTokens(tokens)} tokens`
      : exact
        ? `${formatTokens(tokens)} tokens`
        : `~${formatTokens(tokens)} tokens (estimate)`;
  const sessionBits =
    legacy && (legacy.sessionPromptTokens > 0 || legacy.sessionCompletionTokens > 0)
      ? ` · session in ${formatTokens(legacy.sessionPromptTokens)} / out ${formatTokens(legacy.sessionCompletionTokens)}`
      : "";
  const details: string[] = [];
  const limit = state.contextLimit;
  const source = limit ? CONTEXT_LIMIT_SOURCE_LABELS[limit.source] : undefined;
  if (limit?.tokens !== undefined && source !== undefined) {
    details.push(`limit ${formatTokens(limit.tokens)} (${source})`);
    if (
      limit.requestedTokens !== undefined &&
      limit.providerTokens !== undefined &&
      limit.requestedTokens > limit.tokens
    ) {
      details.push(
        `custom ${formatTokens(limit.requestedTokens)} exceeds provider window ${formatTokens(limit.providerTokens)}; using ${formatTokens(limit.tokens)}`,
      );
    }
    if (limit.compactTriggerTokens !== undefined) {
      const ratio = Math.round((limit.compactTriggerTokens / limit.tokens) * 100);
      details.push(
        `auto-compact at ${formatTokens(limit.compactTriggerTokens)} (${ratio}%)`,
      );
    }
  }
  if (snapshot?.cache.kind === "reported") {
    const cache = [
      snapshot.cache.readTokens !== undefined
        ? `read ${formatTokens(snapshot.cache.readTokens)}`
        : undefined,
      snapshot.cache.creationTokens !== undefined
        ? `write ${formatTokens(snapshot.cache.creationTokens)}`
        : undefined,
      snapshot.cache.uncachedTokens !== undefined
        ? `uncached ${formatTokens(snapshot.cache.uncachedTokens)}`
        : undefined,
    ].filter((value): value is string => value !== undefined);
    details.push(cache.length > 0 ? `cache ${cache.join(" / ")}` : "cache unavailable");
  } else {
    details.push("cache unavailable");
  }
  if (snapshot?.reasoning.kind === "reported") {
    const reasoning = [
      snapshot.reasoning.outputTokens !== undefined
        ? `output ${formatTokens(snapshot.reasoning.outputTokens)}`
        : undefined,
      snapshot.reasoning.inputArtifactTokens !== undefined
        ? `input ${formatTokens(snapshot.reasoning.inputArtifactTokens)}`
        : undefined,
    ].filter((value): value is string => value !== undefined);
    details.push(
      reasoning.length > 0 ? `reasoning ${reasoning.join(" / ")}` : "reasoning unavailable",
    );
  } else {
    details.push("reasoning unavailable");
  }
  if (snapshot) details.push(`scope ${snapshot.scope}`);
  const text = `context: ${messages} messages · ${usedLabel}${sessionBits} · ${details.join(" · ")}`;
  notice(services, "info", text);
  try {
    const carried = await services.session.carriedWork();
    if (carried) notice(services, "info", `carried across compaction: ${carried}`);
  } catch {
    return;
  }
}

function formatCredits(value: number): string {
  return value.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

function relativeAge(fetchedAt: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - fetchedAt) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function resetCountdown(resetAt: number): string {
  const minutes = Math.max(0, Math.ceil((resetAt - Date.now()) / 60_000));
  const hours = String(Math.floor(minutes / 60)).padStart(2, "0");
  return `${hours}h:${String(minutes % 60).padStart(2, "0")}m`;
}

function formatDaysFromNow(timestampMs: number): string {
  const inDays = Math.max(0, Math.ceil((timestampMs - Date.now()) / 86_400_000));
  return `in ${inDays} day${inDays === 1 ? "" : "s"}`;
}

function formatCreditPoolLine(label: string, used: number, limit: number, remaining = Math.max(0, limit - used)): string {
  const pct = limit > 0 ? ` (${((used / limit) * 100).toFixed(1)}% used)` : "";
  return `${label}: **${formatCredits(used)} / ${formatCredits(limit)}**${pct} · ${formatCredits(remaining)} remaining`;
}

function appendAdditionalCreditsAndTotal(lines: string[], balance: ProviderBalance): void {
  const now = Date.now();
  const active = (balance.additionalCredits ?? []).filter(
    (entry) => entry.limit > 0 && (entry.expiresAt === undefined || entry.expiresAt > now),
  );
  if (active.length === 0) return;

  for (const entry of active) {
    const expiry = entry.expiresAt !== undefined
      ? ` · expires ${new Date(entry.expiresAt).toISOString().slice(0, 10)} (${formatDaysFromNow(entry.expiresAt)})`
      : "";
    lines.push(`${formatCreditPoolLine(`${entry.label.toLowerCase()} (${entry.kind})`, entry.used, entry.limit)}${expiry}`);
  }

  const basePools = balance.breakdowns.filter((b) => b.unit !== "percent");
  const basePool = basePools.length === 1
    ? basePools[0]
    : basePools.find((b) => b.label.toLowerCase().includes("credit"));
  if (!basePool) return;

  const totalUsed = basePool.used + active.reduce((sum, entry) => sum + entry.used, 0);
  const totalLimit = basePool.limit + active.reduce((sum, entry) => sum + entry.limit, 0);
  const totalRemaining =
    Math.max(0, basePool.limit - basePool.used) +
    active.reduce((sum, entry) => sum + Math.max(0, entry.limit - entry.used), 0);
  lines.push(formatCreditPoolLine("total credits", totalUsed, totalLimit, totalRemaining));
}

function balanceBody(balance: ProviderBalance): string[] {
  const lines: string[] = [];
  if (balance.accountEmail) lines.push(`account: \`${balance.accountEmail}\``);
  if (balance.plan) lines.push(`plan: **${balance.plan}**`);
  for (const detail of balance.details ?? []) {
    lines.push(`${detail.label}: ${detail.value}`);
  }
  if (balance.provider === "codex" || balance.resetsRemaining !== undefined) {
    lines.push(`resets remaining: **${balance.resetsRemaining ?? "not reported"}**`);
  }
  for (const shown of balance.breakdowns) {
    const remaining = Math.max(0, shown.limit - shown.used);
    if (shown.unit === "percent") {
      lines.push(`${shown.label.toLowerCase()}: **${formatCredits(remaining)}% remaining** · ${formatCredits(shown.used)}% used`);
    } else {
      lines.push(formatCreditPoolLine(shown.label.toLowerCase(), shown.used, shown.limit, remaining));
    }
    if (shown.nextResetAt) {
      lines.push(`resets: ${new Date(shown.nextResetAt).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC")} (in ${resetCountdown(shown.nextResetAt)})`);
    }
    if (shown.description) lines.push(`_${shown.description}_`);
    if (shown.overages > 0) {
      lines.push(`overages: ${formatCredits(shown.overages)} ${shown.currency ?? "USD"}`);
    }
  }
  appendAdditionalCreditsAndTotal(lines, balance);
  if (balance.credits) {
    const credits = balance.credits;
    const label = credits.label ? ` · ${credits.label}` : "";
    lines.push(credits.unlimited ? `credits: **unlimited**${label}`
      : credits.remaining !== undefined ? `credits: **${formatCredits(credits.remaining)} remaining**${label}`
        : `credits: ${credits.available ? "available" : "none available"}${label}`);
  }
  if (balance.overageStatus) lines.push(`overages: ${balance.overageStatus.toLowerCase()}`);
  if (balance.limitReached) lines.push("subscription limit reached");
  if (balance.nextResetAt !== undefined && balance.nextResetAt > 0) {
    const date = new Date(balance.nextResetAt);
    lines.push(`next reset: ${date.toISOString().slice(0, 10)} (${formatDaysFromNow(balance.nextResetAt)})`);
  }
  return lines;
}

export function formatProviderBalanceSection(
  title: string,
  snapshot: BalanceSnapshot,
): string {
  const lines: string[] = ["", `## ${title} balance`, ""];
  const status = snapshot.state === "loading" && !snapshot.balance
    ? "fetching live balance…"
    : snapshot.state === "error" && !snapshot.balance
      ? "balance unavailable — will retry automatically"
      : undefined;
  if (status) {
    lines.push(status);
    return lines.join("\n");
  }
  if (snapshot.balance) {
    lines.push(...balanceBody(snapshot.balance));
    const staleNote = snapshot.state === "error" ? " (stale — refreshing)" : "";
    lines.push(`_updated ${relativeAge(snapshot.balance.fetchedAt)}${staleNote} · refreshes automatically_`);
  }
  return lines.join("\n");
}

export function formatKiroQuotaSection(
  state: "loading" | "unavailable" | KiroUsageLimits,
): string {
  if (state === "loading") {
    return ["", "## Kiro AI balance", "", "fetching live balance…"].join("\n");
  }
  if (state === "unavailable") {
    return ["", "## Kiro AI balance", "", "balance unavailable — will retry automatically"].join("\n");
  }
  const balance = kiroBalanceFromLimits(state);
  return formatProviderBalanceSection("Kiro AI", { state: "ready", balance });
}

export function handleUsage(services: AppServices): void {
  const provider = services.session.getState().provider;
  const fetchBalance = provider && balanceFetcher(provider);
  const releaseBalance = provider && fetchBalance ? ensureProviderBalancePolling(provider, fetchBalance) : undefined;
  const renderUsageBody = (): string => {
    const state = services.session.getState();
    const body = formatSessionUsage(services.session.usageReport(), {
      sessionId: state.sessionId,
      ...(state.title ? { title: state.title } : {}),
    });
    const title = state.provider && balanceTitle(state.provider);
    if (!state.provider || !title) return body;
    const snapshot = getProviderBalanceSnapshot(state.provider);
    if (snapshot.state === "idle") return body;
    return `${body}\n${formatProviderBalanceSection(title, snapshot)}`;
  };
  const report = services.session.usageReport();
  const source = createUsagePagerSource({
    subscribe: (listener) => {
      const unsubscribeSession = services.session.subscribe(listener);
      const unsubscribeBalances = subscribeProviderBalances(listener);
      return () => {
        unsubscribeSession();
        unsubscribeBalances();
        releaseBalance?.();
      };
    },
    renderBody: renderUsageBody,
  });
  const opened = services.overlay.openPager(
    "Session usage",
    renderUsageBody(),
    source,
    undefined,
    "force",
  );
  if (opened) return;
  source.dispose();
  const { totals } = report;
  if (totals.requests === 0) {
    notice(services, "info", "usage: no provider token usage recorded yet in this session");
    return;
  }
  const rate = usageCacheHitRate(totals);
  const latest = latestMainCacheLabel(report);
  const cache = rate === undefined ? "" : ` · cache ${(rate * 100).toFixed(1)}%`;
  notice(
    services,
    "info",
    `usage: ${totals.routes} route${totals.routes === 1 ? "" : "s"} · ${totals.requests} request${totals.requests === 1 ? "" : "s"} · in ${totals.promptTokens.toLocaleString()} / out ${totals.completionTokens.toLocaleString()} · total ${totals.totalTokens.toLocaleString()}${cache}${latest ? ` · ${latest}` : ""}`,
  );
}

function showCompactionFailure(services: AppServices, error: unknown): void {
  if (error instanceof Error && error.name === "AbortError") {
    notice(services, "info", "compaction cancelled");
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  notice(services, "warn", `Compaction failed: ${compactionFailureDetail(message)}`);
}

export async function handleCompact(services: AppServices): Promise<void> {
  if (services.session.getState().running) {
    notice(services, "warn", "wait for the current operation to finish");
    return;
  }
  if (services.session.getState().compacting) {
    notice(services, "info", "compaction already in progress…");
    return;
  }
  const historyLen = services.session.messages.length;
  const visualCount = conversationItemCount(services.transcript.getState());
  if (historyLen === 0 && visualCount === 0) {
    notice(services, "info", "nothing to compact yet — more conversation is needed");
    return;
  }

  try {
    const transcript = serializeTranscriptForCompaction(
      services.transcript.getState(),
      (toolCallId) => services.session.spool.tail(toolCallId),
    );
    const result = await services.session.compact(transcript || undefined, 2);
    if (!result.summarized || !result.report) {
      notice(services, "info", "nothing to compact yet — more conversation is needed");
      return;
    }
    flash(services, `compacted · ${compactionTokenLabel(result.report)}`, {
      key: "compact", durationMs: 2200,
    });
  } catch (error) {
    showCompactionFailure(services, error);
  }
}

export async function handleSave(
  services: AppServices,
  invocation: CommandInvocation,
): Promise<void> {
  const messages = services.session.messages;
  if (messages.length === 0) {
    notice(services, "info", "nothing to save yet");
    return;
  }
  try {
    await services.session.persistNow(invocation.args.trim() || undefined);
    notice(services, "info", `saved session ${services.session.sessionId}`);
  } catch {
    const rec = await upsertSession(
      services.session.sessionId,
      [...messages],
      invocation.args.trim() || undefined,
    ).catch(() => undefined);
    notice(services, "info", rec ? `saved session ${rec.id}` : "save failed");
  }
}

export async function handleReset(services: AppServices): Promise<void> {
  services.session.subagents.purge();
  services.session.subagents.setEnabled(false);
  await services.session.promptHistory.flush().catch(() => undefined);
  const result = await clearAllHistory();
  services.session.resetPromptHistory();
  notice(services, "info", `history cleared · ${result.detail || "ok"}`);
}

export function handleAllow(services: AppServices, invocation: CommandInvocation): void {
  const arg = invocation.args.trim();
  if (!arg || arg === "list" || arg === "ls") {
    const list = services.session.allowedTools();
    notice(
      services,
      "info",
      list.length ? `allowed: ${list.join(", ")}` : "no session allowances",
    );
    return;
  }
  services.session.allowTool(arg);
  notice(services, "info", `allowed for session: ${arg}`);
}

export function handleDisallow(services: AppServices, invocation: CommandInvocation): void {
  const arg = invocation.args.trim();
  if (!arg) {
    notice(services, "info", "usage: /disallow <tool>");
    return;
  }
  services.session.disallowTool(arg);
  notice(services, "info", `disallowed: ${arg}`);
}

export function handleCwd(services: AppServices, invocation: CommandInvocation): void {
  const arg = invocation.args.trim();
  if (!arg) {
    notice(services, "info", `cwd: ${safeCwd()}`);
    return;
  }
  const target = resolve(safeCwd(), arg);
  if (!existsSync(target)) {
    notice(services, "warn", `no such directory: ${target}`);
    return;
  }
  try {
    process.chdir(target);
    notice(services, "info", `cwd → ${target}`);
    void services.mcp.refresh().catch(() => undefined);
  } catch (error) {
    notice(
      services,
      "warn",
      `could not chdir: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

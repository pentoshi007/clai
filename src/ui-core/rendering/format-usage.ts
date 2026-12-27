import { getProvider } from "../../llm/router.js";
import {
  usageCacheHitRate,
  type SessionUsageReport,
  type SessionUsageRoute,
  type SessionUsageTotals,
} from "../../app/controllers/session-usage-ledger.js";

import { usageSourceLabel } from "../../app/controllers/session-usage-source.js";

const MISSING = "—";

const HEADERS = [
  "PROVIDER / MODEL",
  "API",
  "REQ",
  "IN",
  "OUT",
  "TOTAL",
  "CACHED",
  "CACHE HIT",
  "BILLED",
] as const;

const ALIGNS = ["---", "---", "---:", "---:", "---:", "---:", "---:", "---:", "---:"] as const;

export interface SessionUsageContext {
  readonly sessionId: string;
  readonly title?: string | undefined;
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, "\\|");
}

function code(text: string): string {
  return `\`${escapeCell(text)}\``;
}

function bold(text: string): string {
  return `**${escapeCell(text)}**`;
}

function routeLabel(route: SessionUsageRoute): string {
  const provider = route.provider ? getProvider(route.provider).displayName : "unknown provider";
  const label = `${provider} / ${route.model ?? "unknown model"}`;
  return route.source ? `${usageSourceLabel(route.source)} · ${label}` : label;
}

function count(value: number): string {
  return value.toLocaleString("en-US");
}

function optionalCount(value: number | undefined): string {
  return value === undefined ? MISSING : count(value);
}

function percent(value: number | undefined): string {
  if (value === undefined) return MISSING;
  const scaled = value * 100;
  if (scaled > 0 && scaled < 0.1) return "<0.1%";
  return `${scaled.toFixed(1)}%`;
}

function apiLabel(entry: { apis?: readonly string[] | undefined; api?: string | undefined }): string {
  const apis = entry.apis ?? (entry.api ? [entry.api] : []);
  if (apis.length === 0) return MISSING;
  if (apis.length === 1) return apis[0]!;
  return apis.join(", ");
}

function billed(charges: SessionUsageRoute["charges"]): string {
  if (charges.length === 0) return MISSING;
  return charges
    .map((charge) => {
      const amount = charge.amount.toLocaleString("en-US", {
        maximumFractionDigits: 6,
      });
      const unit = charge.label ?? charge.unit;
      return charge.currency
        ? `${charge.currency} ${amount}${unit.toLowerCase() === charge.currency.toLowerCase() ? "" : ` ${unit}`}`
        : `${amount} ${unit}`;
    })
    .join(", ");
}

function metrics(entry: SessionUsageRoute | SessionUsageTotals): readonly string[] {
  const completionKnown = entry.completionTokensKnown !== false;
  const total = completionKnown
    ? entry.promptTokens + entry.completionTokens
    : entry.totalTokens;
  return [
    count(entry.requests),
    count(entry.promptTokens),
    completionKnown ? count(entry.completionTokens) : MISSING,
    completionKnown ? count(total) : optionalCount(entry.totalTokens > 0 ? total : undefined),
    optionalCount(entry.cachedPromptTokens),
    percent(usageCacheHitRate(entry)),
    billed(entry.charges),
  ];
}

function row(cells: readonly string[]): string {
  return `| ${cells.join(" | ")} |`;
}

function plural(value: number, singular: string): string {
  return `${count(value)} ${singular}${value === 1 ? "" : "s"}`;
}

function telemetry(route: SessionUsageRoute): string | undefined {
  const parts: string[] = [];
  if (
    route.cachedPromptTokens !== undefined &&
    route.cacheBasePromptTokens !== undefined &&
    route.cacheBasePromptTokens !== route.promptTokens
  ) {
    parts.push(`cache measured input ${count(route.cacheBasePromptTokens)}`);
  }
  const unpaired = (route.cachedPromptTokens ?? 0) - (route.pairedCachedPromptTokens ?? 0);
  if (unpaired > 0) parts.push(`cache reads without paired input ${count(unpaired)}`);
  if (route.pairedCacheRequests > 0 && route.pairedCacheRequests < route.requests) {
    parts.push(`cache coverage ${count(route.pairedCacheRequests)}/${count(route.requests)} requests`);
  }
  if (route.cacheCreationTokens !== undefined) {
    parts.push(`cache write ${count(route.cacheCreationTokens)}`);
  }
  if (route.uncachedPromptTokens !== undefined) {
    parts.push(`uncached input ${count(route.uncachedPromptTokens)}`);
  }
  if (route.reasoningObserved) {
    if (route.reasoningTokens && route.reasoningTokens > 0) {
      parts.push(`reasoning ${count(route.reasoningTokens)}`);
    } else if (route.reasoningTokens === 0) {
      parts.push("reasoning observed (provider reported 0 tokens)");
    } else {
      parts.push("reasoning observed (token count not reported)");
    }
  } else if (route.reasoningTokens !== undefined) {
    parts.push(`reasoning ${count(route.reasoningTokens)}`);
  }
  if (route.estimatedRequests > 0) {
    parts.push(plural(route.estimatedRequests, "estimated request"));
  }
  if (route.unmeasuredPromptRequests > 0) {
    parts.push(`${plural(route.unmeasuredPromptRequests, "request")} without an input count`);
  }
  if (parts.length === 0) return undefined;
  return `- ${code(routeLabel(route))} — ${parts.join(" · ")}`;
}

export function latestMainCacheLabel({ latestMainCache }: SessionUsageReport): string | undefined {
  if (!latestMainCache) return;
  const { cachedPromptTokens, promptTokens } = latestMainCache;
  const rate = percent(cachedPromptTokens / promptTokens);
  return `Latest main request: ${rate} cache hit (${count(cachedPromptTokens)} of ${count(promptTokens)} input tokens)`;
}

export function formatSessionUsage(
  report: SessionUsageReport,
  context: SessionUsageContext,
): string {
  const subject = context.title
    ? `${escapeCell(context.title)} · ${code(context.sessionId)}`
    : code(context.sessionId);

  if (report.routes.length === 0) {
    return [
      "# Session usage",
      "",
      subject,
      "",
      "No provider token usage has been recorded in this session yet.",
      "",
      "> Send a prompt first — every count comes from the provider's own usage report.",
    ].join("\n");
  }

  const { totals } = report;
  const summary = [
    bold(plural(totals.routes, "provider/model route")),
    bold(plural(totals.requests, "request")),
    bold(`${count(totals.totalTokens)} tokens`),
  ].join(" · ");

  const latest = latestMainCacheLabel(report);
  const lines = [
    "# Session usage",
    "",
    `${subject} · ${summary}`,
    "",
    ...(latest ? [latest, ""] : []),
    row(HEADERS),
    row(ALIGNS),
    ...[...report.routes]
      .sort((left, right) => (left.source?.number ?? 0) - (right.source?.number ?? 0))
      .map((route) => row([code(routeLabel(route)), escapeCell(apiLabel(route)), ...metrics(route)])),
    row([bold(`TOTAL · ${plural(totals.routes, "route")}`), escapeCell(apiLabel(totals)), ...metrics(totals).map(bold)]),
  ];

  const details = report.routes
    .map(telemetry)
    .filter((line): line is string => line !== undefined);
  if (details.length > 0) {
    lines.push("", "### Additional provider telemetry", "", ...details);
  }

  lines.push(
    "",
    `> ${code(MISSING)} = not reported by the provider`,
    "> cache hit = cached input ÷ measured input, counted only over requests that reported caching; table rates are token-weighted across the session",
    "> every number is scoped to this session and comes from provider usage reports",
  );
  if (report.routes.some((route) => route.source)) {
    lines.push(
      "> subagent-N rows track each subagent separately; unprefixed rows belong to the main agent",
      "> session naming is excluded; TOTAL includes main-agent and subagent usage",
    );
  }
  if (totals.charges.length > 0) {
    lines.push(
      "> billed = provider-reported credits/cost; clai does not estimate prices",
    );
  }
  return lines.join("\n");
}

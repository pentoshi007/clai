import { MIN_CUSTOM_CONTEXT_LIMIT_TOKENS } from "../../llm/context-windows.js";
import type { ContextUsageSnapshot } from "../../llm/token-usage.js";

export type StatusDensity = "xs" | "sm" | "md" | "lg";

export function formatContextK(n: number): string {
  const v = Math.max(0, Math.floor(n));
  if (v < 1000) return String(v);
  if (v < 1_000_000) {
    const k = v / 1000;
    if (k >= 100) {
      const r = Math.round(k);
      return r >= 1000 ? "1M" : `${r}k`;
    }
    return `${k.toFixed(1).replace(/\.0$/, "")}k`;
  }
  const m = v / 1_000_000;
  if (m >= 100) return `${Math.round(m)}M`;
  return `${m.toFixed(1).replace(/\.0$/, "")}M`;
}

/**
 * Leads the footer context chip so it reads as editable (click or ctrl+L):
 * Nerd Font `nf-fa-pencil` (U+F040). Like the Powerline branch icon beside
 * it, it needs a patched terminal font. It must stay in the BMP: astral
 * icons (e.g. Material `nf-md-*`) are measured as two cells by both layout
 * engines but drawn in one, which shifts the chip off the composer edge.
 */
export const CONTEXT_EDIT_ICON = "\uf040";

/** Icon plus the space that separates it from the value. */
export function contextEditPrefix(unicode = true): string {
  return unicode ? `${CONTEXT_EDIT_ICON} ` : "";
}

export function contextChipForDensity(
  usage: ContextUsageSnapshot | undefined,
  _density: StatusDensity,
): string | undefined {
  if (!usage) return undefined;
  return contextChipLabel(usage.contextTokens, usage.contextLimit);
}

export function contextChipLabel(tokens: number, limit: number): string {
  const used = formatContextK(tokens);
  return limit > 0 ? `${used}/${formatContextK(limit)}` : used;
}

export function parseContextLimitInput(value: string): number | undefined | null {
  const text = value.trim().toLowerCase().replace(/,/g, "");
  if (!text) return undefined;
  const match = /^(\d+(?:\.\d+)?)\s*([km]?)$/.exec(text);
  if (!match) return null;
  const amount = Number(match[1]);
  const scale = match[2] === "m" ? 1_000_000 : match[2] === "k" ? 1_000 : 1;
  const tokens = Math.floor(amount * scale);
  return Number.isFinite(tokens) && tokens >= MIN_CUSTOM_CONTEXT_LIMIT_TOKENS ? tokens : null;
}

export type ContextUsageSeverity = "normal" | "warn" | "critical";

export function contextUsageSeverity(
  usage: ContextUsageSnapshot | undefined,
): ContextUsageSeverity {
  if (!usage || usage.contextLimit <= 0) return "normal";
  const ratio = usage.contextTokens / usage.contextLimit;
  if (ratio >= 0.85) return "critical";
  if (ratio >= 0.6) return "warn";
  return "normal";
}

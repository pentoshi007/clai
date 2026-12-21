import { generationTokensPerSecond, type GenerationProgress } from "../../llm/generation-metrics.js";
import type { ContextUsageSnapshot } from "../../llm/token-usage.js";
import { contextChipForDensity, contextEditPrefix } from "./context-limit.js";
import { statusDensityForWidth } from "./status-segments.js";
import { renderColumns } from "./text-width.js";

function rateLabel(generation: GenerationProgress | undefined, available: number): string | undefined {
  const speed = generationTokensPerSecond(generation);
  if (speed === undefined) return undefined;
  const rate = `${generation?.estimated ? "~" : ""}${speed.toFixed(1)} tps`;
  if (generation?.phase !== "reasoning") return rate;
  return renderColumns(`think ${rate}`) <= available ? `think ${rate}` : `thk ${rate}`;
}

/**
 * Right-hand footer metrics. `context` is the bare value; callers draw it
 * after `contextEditPrefix()`, whose columns are reserved here so the chip
 * and the rate drop out together when space runs short.
 */
export function footerMetrics(
  usage: ContextUsageSnapshot,
  generation: GenerationProgress | undefined,
  columns: number,
  unicode = true,
): { readonly context: string | undefined; readonly rate: string | undefined } {
  const density = statusDensityForWidth(columns);
  const chip = contextChipForDensity(usage, density);
  const context = density === "xs" || density === "sm" ? chip?.split("/")[0] : chip;
  const available = Math.max(0, Math.floor(columns) - 9);
  const rate = rateLabel(generation, available);
  const labelled = context ? `${contextEditPrefix(unicode)}${context}` : undefined;
  if (rate && renderColumns(rate) <= available) {
    const fitsContext = labelled && renderColumns(`${rate} · ${labelled}`) <= available;
    return { rate, context: fitsContext ? context : undefined };
  }
  return {
    rate: undefined,
    context: labelled && renderColumns(labelled) <= available ? context : undefined,
  };
}

import { clipSegment } from "../rendering/status-segments.js";
import { terminalWidth } from "../rendering/text-width.js";

export const COMPOSER_FRAME_COLUMNS = 3;

export const COMPOSER_CHROME_COLUMNS = COMPOSER_FRAME_COLUMNS;

export interface ComposerTopBorderParts {
  readonly leftRules: number;
  readonly metaLabel: string;
  readonly rightRules: number;
}

const TOP_EDGE_RULES = 2;

export function composerTopBorderParts(
  width: number,
  meta: string,
): ComposerTopBorderParts {
  const total = Math.max(0, Math.floor(width));
  const fallback: ComposerTopBorderParts = {
    leftRules: Math.max(0, total - TOP_EDGE_RULES),
    metaLabel: "",
    rightRules: Math.min(TOP_EDGE_RULES, total),
  };
  const metaBudget = total - TOP_EDGE_RULES * 2 - 2;
  const trimmedMeta = meta.trim();
  if (trimmedMeta === "" || metaBudget <= 0) return fallback;
  const metaLabel = ` ${clipSegment(trimmedMeta, metaBudget)} `;
  const metaWidth = terminalWidth(metaLabel);
  if (metaWidth > metaBudget + 2) return fallback;
  return {
    leftRules: total - TOP_EDGE_RULES - metaWidth,
    metaLabel,
    rightRules: TOP_EDGE_RULES,
  };
}

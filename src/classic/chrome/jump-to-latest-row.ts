import { jumpToLatestLabel } from "../../ui-core/rendering/jump-to-latest.js";
import { clipToWidth, padToWidth, sliceFromColumn } from "../render/ansi-text.js";
import type { InkTheme } from "../render/ink-theme.js";
import { layoutWidth } from "../render/measure.js";

export interface JumpToLatestOverlay {
  readonly line: string;
  readonly left: number;
  readonly width: number;
}

export function jumpToLatestOverlay(input: {
  readonly ink: InkTheme;
  readonly columns: number;
  readonly row: string;
}): JumpToLatestOverlay | undefined {
  const columns = Math.max(1, Math.floor(input.columns));
  const label = jumpToLatestLabel(Math.min(columns, Math.max(3, Math.floor(columns / 3))), input.ink.unicode);
  if (!label) return undefined;
  const width = layoutWidth(label);
  const left = Math.max(0, Math.floor((columns - width) / 2));
  const before = padToWidth(clipToWidth(input.row, left), left);
  const after = clipToWidth(sliceFromColumn(input.row, left + width), Math.max(0, columns - left - width));
  return {
    line: `${before}${input.ink.style(label, { fg: "white", bg: "chip", bold: true })}${after}`,
    left,
    width,
  };
}

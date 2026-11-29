import { cwdViewportWidth, statusDensityForWidth } from "../../ui-core/rendering/status-segments.js";
import { clipToWidth, middleClipPlain } from "../render/ansi-text.js";
import type { InkTheme } from "../render/ink-theme.js";
import { layoutWidth } from "../render/measure.js";

export interface FooterLocationInput {
  readonly ink: InkTheme;
  /** Full status row width; sizes the path the way OpenTUI sizes its cwd viewport. */
  readonly columns: number;
  /** Columns left for the location once the hints and metrics are placed. */
  readonly budget: number;
  /** Home-relative cwd. */
  readonly path: string;
  readonly branch: string | undefined;
}

/** Narrowest branch worth drawing; below this it would be just an icon and a letter. */
const MIN_BRANCH_COLUMNS = 4;

/**
 * `~/repo  branch` for the footer, matching the OpenTUI status line: the path
 * gets the same width cap, the branch follows in the accent color, and the
 * branch is clipped before the path when space runs short.
 */
export function footerLocation(input: FooterLocationInput): string {
  const { ink } = input;
  const budget = Math.max(0, Math.floor(input.budget));
  if (budget === 0) return "";
  const pathCap = cwdViewportWidth(input.columns, statusDensityForWidth(input.columns), layoutWidth(input.path));
  const pathBudget = Math.min(pathCap, budget);
  const path = pathBudget > 0 ? middleClipPlain(input.path, pathBudget, ink.glyphs.ellipsis) : "";
  const shown = path === "" ? "" : ink.fg("muted", path);
  if (input.branch === undefined) return shown;
  const icon = ink.unicode ? "" : "@";
  const branchBudget = budget - layoutWidth(path);
  if (branchBudget < MIN_BRANCH_COLUMNS) return shown;
  const branch = clipToWidth(`${path === "" ? "" : " "}${icon} ${input.branch}`, branchBudget, ink.glyphs.ellipsis);
  return `${shown}${ink.fg("userBorder", branch)}`;
}

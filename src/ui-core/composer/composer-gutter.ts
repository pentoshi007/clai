import type { Mode } from "../../types.js";
import { modeIndicatorPresentation } from "../rendering/status-segments.js";

/**
 * The mode badge that leads the composer's first row, shared by OpenTUI and
 * classic so both draw the same pill in the same columns.
 *
 *   ┃ ▐AGENT  ❯ first line of the draft          ┃
 *   ┃          wrapped lines hang under the text ┃
 *
 * The gutter is sized for the widest mode so switching modes never moves the
 * prompt mark or rewraps the draft.
 */

const ALL_MODES: readonly Mode[] = ["agent", "ask", "plan"];

/** Half-block cap drawn in the badge color on the composer background. */
export const MODE_BADGE_CAP = "▐";

export interface ModeBadgeParts {
  /** Leading cap, empty when the terminal cannot draw block glyphs. */
  readonly cap: string;
  /** Text painted on the badge plate, padding included. */
  readonly plate: string;
}

export function modeBadgeParts(mode: Mode, unicode = true): ModeBadgeParts {
  const label = modeIndicatorPresentation(mode).label;
  // Without the cap the plate gets symmetric padding, so both forms share a width.
  return unicode ? { cap: MODE_BADGE_CAP, plate: `${label} ` } : { cap: "", plate: ` ${label} ` };
}

function badgeColumns(mode: Mode): number {
  const { cap, plate } = modeBadgeParts(mode);
  return cap.length + plate.length;
}

/** Columns of the widest badge. */
export const MODE_BADGE_MAX_COLUMNS = Math.max(...ALL_MODES.map(badgeColumns));

/** Columns reserved left of the prompt mark: widest badge plus a one-column gap. */
export const COMPOSER_MODE_GUTTER_COLUMNS = MODE_BADGE_MAX_COLUMNS + 1;

/** Blank columns that follow a mode's badge to fill the fixed gutter. */
export function modeGutterPadding(mode: Mode): string {
  return " ".repeat(Math.max(1, COMPOSER_MODE_GUTTER_COLUMNS - badgeColumns(mode)));
}

/** Border and inner padding on both sides plus the `❯ ` mark. */
export const COMPOSER_FRAME_COLUMNS = 6;

/** Every column of a composer row that is not draft text. */
export const COMPOSER_CHROME_COLUMNS = COMPOSER_FRAME_COLUMNS + COMPOSER_MODE_GUTTER_COLUMNS;

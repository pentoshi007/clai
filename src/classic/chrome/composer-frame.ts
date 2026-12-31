import type { FollowUpMode } from "../../app/follow-up-mode.js";
import type { Mode } from "../../types.js";
import type { ThemeHint } from "../../ui-core/bootstrap/capabilities.js";
import { COMPOSER_CHROME_COLUMNS } from "../../ui-core/composer/composer-gutter.js";
import {
  countComposerVisualLines,
  resolveComposerTextRows,
} from "../../ui-core/composer/composer-height.js";
import { clipComposerMeta } from "../../ui-core/composer/composer-meta.js";
import { composerPlaceholder, type ComposerPhase } from "../../ui-core/composer/composer-placeholder.js";
import { colorHex, composerBorderToken, themeFor } from "../../ui-core/rendering/theme.js";
import type { ThemeToken } from "../render/ink-theme.js";
import type { Identity } from "../../identity.js";
import { COMPOSER_BORDER_ROWS } from "./row-budget.js";

export type { ComposerPhase };

export interface ComposerFrameInput {
  readonly columns: number;
  readonly allocatedRows: number;
  readonly text: string;
  readonly mode: Mode;
  readonly phase: ComposerPhase;
  readonly followUpMode?: FollowUpMode | undefined;
  readonly unicode: boolean;
  readonly metaLabel?: string | undefined;
  readonly themeHint?: ThemeHint | undefined;
  readonly identity?: Identity | undefined;
  readonly identitySwitchHint?: string | undefined;
  readonly subagent?: boolean | undefined;
}

export interface ComposerFrame {
  readonly width: number;
  readonly textWidth: number;
  readonly textRows: number;
  readonly borderStyle: "round" | "classic";
  readonly borderColor: string;
  readonly markColor: ThemeToken;
  readonly mark: string;
  readonly mode: Mode;
  readonly placeholder: string;
  readonly showCaret: boolean;
  readonly meta: string;
}

/**
 * Classic terminals often send a bare CR for Shift+Enter, and classic does not
 * negotiate an extended keyboard protocol, so it advertises the chord that
 * always inserts a newline. Shift+Enter still works where the terminal sends it.
 */
export const CLASSIC_NEWLINE_LABEL = "Ctrl+N newline";

/** Border + padding + mode gutter + `❯ ` + clip column, matching the OpenTUI composer. */
export const COMPOSER_CHROME_COLS = COMPOSER_CHROME_COLUMNS;

export const COMPOSER_TEXT_LEFT = 2;

export function composerFrame(input: ComposerFrameInput): ComposerFrame {
  const width = Math.max(1, Math.floor(input.columns));
  const textWidth = Math.max(1, width - COMPOSER_CHROME_COLS);
  const budget = Math.max(1, input.allocatedRows - COMPOSER_BORDER_ROWS);
  const textRows = resolveComposerTextRows(
    countComposerVisualLines(input.text, textWidth, budget),
    budget,
  );
  const suspended = input.phase === "suspended";
  const delivery = input.phase === "running" ? input.followUpMode : undefined;
  const modeToken = composerBorderToken(input.mode);

  return {
    width,
    textWidth,
    textRows,
    borderStyle: input.unicode ? "round" : "classic",
    borderColor: colorHex(themeFor(input.themeHint ?? "dark", input.identity)[modeToken]),
    markColor: suspended ? "muted" : modeToken,
    mark: input.unicode ? "❯" : ">",
    mode: input.mode,
    placeholder: composerPlaceholder({
      identity: input.identity,
      phase: input.phase,
      followUpMode: delivery,
      width: textWidth,
      newlineLabel: CLASSIC_NEWLINE_LABEL,
      identitySwitchHint: input.identitySwitchHint,
      subagent: input.subagent,
      unicode: input.unicode,
    }),
    showCaret: !suspended,
    meta: clipComposerMeta(input.metaLabel ?? "", width, delivery),
  };
}

export function composerTextRowsWanted(input: {
  readonly columns: number;
  readonly text: string;
}): number {
  const textWidth = Math.max(1, Math.floor(input.columns) - COMPOSER_CHROME_COLS);
  return countComposerVisualLines(input.text, textWidth);
}

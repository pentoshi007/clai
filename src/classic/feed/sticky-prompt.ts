import { sanitizeDisplayText } from "../../ui-core/rendering/sanitize-display.js";
import type { InkTheme } from "../render/ink-theme.js";
import { clipToWidth, sealStyle } from "../render/ansi-text.js";
import type { FeedBlock } from "./feed-blocks.js";
import type { TranscriptWindow } from "./transcript-window.js";

/**
 * The user block whose turn is shown at the top of the viewport, while that
 * prompt's first row is scrolled above it. Undefined when a prompt starts on
 * the top row, or nothing above it is a prompt (so the first prompt in view
 * never gets a sticky copy).
 */
export function stickyPromptBlock(
  window: TranscriptWindow,
  blocks: readonly FeedBlock[],
): FeedBlock | undefined {
  const top = window.rows[0];
  if (!top || window.rows.length < window.viewportRows) return undefined;
  if (top.block.kind === "user" && top.lineIndex === 0) return undefined;
  const index = blocks.findIndex((block) => block.key === top.block.key);
  for (let at = index; at >= 0; at -= 1) {
    if (blocks[at]!.kind === "user") return blocks[at];
  }
  return undefined;
}

/** The pinned prompt row, styled like the first row of a classic prompt block. */
export function stickyPromptLine(ink: InkTheme, text: string, width: number): string {
  const flat = sanitizeDisplayText(text).replace(/\s+/g, " ").trim();
  const mark = ink.fg("userBorder", ink.unicode ? "› " : "> ");
  const row = clipToWidth(`${mark}${ink.fg("foreground", flat)}`, Math.max(1, width), ink.glyphs.ellipsis);
  return ink.richColor ? ink.band(row, width, { bg: "userBg" }) : sealStyle(row);
}

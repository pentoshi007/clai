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
  scrollingUp = true,
): FeedBlock | undefined {
  const top = window.rows[0];
  if (!top || window.rows.length < window.viewportRows) return undefined;
  if (top.block.kind === "user" && top.lineIndex === 0) return undefined;
  const index = blocks.findIndex((block) => block.key === top.block.key);
  for (let at = index; at >= 0; at -= 1) {
    if (blocks[at]!.kind !== "user") continue;
    // In the latest turn the prompt is pinned only while scrolling back up
    // through it; between earlier prompts it stays in either direction.
    let last = blocks.length - 1;
    while (last > at && blocks[last]!.kind !== "user") last -= 1;
    const latest = last === at;
    return latest && (window.offset === 0 || !scrollingUp) ? undefined : blocks[at];
  }
  return undefined;
}

/** Tracks whether the reader last moved the transcript up, ignoring growth from new content. */
export interface StickyScrollState {
  readonly scrollAbove: number;
  readonly totalRows: number;
  readonly up: boolean;
  /** Counts reader-driven movements; a change means "the transcript just moved". */
  readonly moves: number;
}

export function stickyScrollDirection(last: StickyScrollState, window: TranscriptWindow): StickyScrollState {
  const moved = window.totalRows === last.totalRows && window.scrollAbove !== last.scrollAbove;
  if (!moved && window.totalRows === last.totalRows && window.scrollAbove === last.scrollAbove) return last;
  return {
    scrollAbove: window.scrollAbove,
    totalRows: window.totalRows,
    up: moved ? window.scrollAbove < last.scrollAbove : last.up,
    moves: moved ? last.moves + 1 : last.moves,
  };
}

/** The pinned prompt row, styled like the first row of a classic prompt block. */
export function stickyPromptLine(ink: InkTheme, text: string, width: number, fading = false): string {
  const flat = sanitizeDisplayText(text).replace(/\s+/g, " ").trim();
  const mark = ink.fg(fading ? "hint" : "userBorder", ink.unicode ? "› " : "> ");
  const row = clipToWidth(`${mark}${ink.fg(fading ? "hint" : "foreground", flat)}`, Math.max(1, width), ink.glyphs.ellipsis);
  return ink.richColor ? ink.band(row, width, { bg: "userBg" }) : sealStyle(row);
}

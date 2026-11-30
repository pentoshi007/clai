import { clipToWidth } from "../render/ansi-text.js";
import type { InkTheme } from "../render/ink-theme.js";

export interface QueueHiddenViewInput {
  readonly ink: InkTheme;
  readonly columns: number;
  readonly queued: number;
  readonly queueVisible: boolean;
}

export function queueHiddenVisible(input: Pick<QueueHiddenViewInput, "queued" | "queueVisible">): boolean {
  return input.queued > 0 && !input.queueVisible;
}

export function queueHiddenRow(input: QueueHiddenViewInput): string {
  const { ink } = input;
  const separator = ink.fg("muted", ` ${ink.glyphs.separator} `);
  const count = ink.fg("activity", `${ink.glyphs.warning} ${input.queued} queued (hidden)`);
  const show = `${ink.fg("toolText", "ctrl+Z")}${ink.fg("hint", ":show")}`;
  return clipToWidth(`${count}${separator}${show}`, Math.max(1, Math.floor(input.columns)), ink.glyphs.ellipsis);
}

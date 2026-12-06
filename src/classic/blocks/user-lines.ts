import { sanitizeDisplayText } from "../../ui-core/rendering/sanitize-display.js";
import { layoutUserPrompt, USER_COLLAPSE_ROWS } from "../../ui-core/rendering/user-message-wrap.js";
import type { UserItem } from "../../ui-core/state/transcript-types.js";
import { sealStyle } from "../render/ansi-text.js";
import { clipRow, type BlockContext } from "./block-context.js";
import { appendDisclosure } from "./disclosure-lines.js";

export function buildUserLines(ctx: BlockContext, item: UserItem): string[] {
  const text = sanitizeDisplayText(item.text).trimEnd();
  const expanded = ctx.state.itemOverrides.get(item.id) ?? false;
  const { lines: shown, totalRows } = layoutUserPrompt(text, ctx.width, 3, expanded);
  const mark = ctx.ink.fg("userBorder", ctx.ink.unicode ? "› " : "> ");
  const lines = shown.map((line, index) => clipRow(ctx, `${index === 0 ? mark : "  "}${ctx.ink.fg("foreground", line)}`));
  if (totalRows > USER_COLLAPSE_ROWS) {
    appendDisclosure(ctx, lines, expanded, { hidden: totalRows - shown.length, indent: 2, chord: "Enter" });
  }
  return lines.map((row) => ctx.ink.richColor ? ctx.ink.band(row, ctx.width, { bg: "userBg" }) : sealStyle(row));
}

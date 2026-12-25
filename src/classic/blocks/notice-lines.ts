import { sanitizeDisplayText } from "../../ui-core/rendering/sanitize-display.js";
import { GOAL_GLYPH, GOAL_GLYPH_ASCII } from "../../ui-core/rendering/goal-format.js";
import type { NoticeItem } from "../../ui-core/state/transcript-types.js";
import { viewFullLabel } from "../../ui-core/rendering/view-full.js";
import type { ThemeToken } from "../render/ink-theme.js";
import { wrapWithPrefixes } from "../render/wrap.js";
import { clipRow, type BlockContext } from "./block-context.js";

const NOTICE_INDENT = 2;

function noticeToken(item: NoticeItem): ThemeToken {
  if (item.level === "error") return "diffDel";
  if (item.level === "warn") return "activity";
  return item.tone === "goal" ? "magenta" : "muted";
}

function noticeMark(ctx: BlockContext, item: NoticeItem): string {
  if (item.tone === "goal") return ctx.ink.unicode ? GOAL_GLYPH : GOAL_GLYPH_ASCII;
  if (item.level === "warn") return ctx.glyphs.warning;
  return ctx.ink.unicode ? "•" : "*";
}

export function buildNoticeLines(ctx: BlockContext, item: NoticeItem): string[] {
  const token = noticeToken(item);
  const lines = wrapWithPrefixes(sanitizeDisplayText(item.text), { width: ctx.width, firstPrefix: `${noticeMark(ctx, item)} `, nextPrefix: "  " })
    .map((row) => clipRow(ctx, ctx.ink.fg(token, row)));
  if (item.fullText !== undefined) {
    const label = viewFullLabel(ctx.width - NOTICE_INDENT);
    if (label) {
      lines.push(`${" ".repeat(NOTICE_INDENT)}${ctx.ink.fg("accent", label)}`);
      ctx.disclosures?.push({
        lineIndex: (ctx.lineOffset ?? 0) + lines.length - 1,
        column: NOTICE_INDENT,
        width: label.length,
      });
    }
  }
  return lines;
}

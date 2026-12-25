import { toastTruncated, type ToastItem, type ToastLevel } from "../../ui-core/controllers/toast-controller.js";
import { clipToWidth } from "../render/ansi-text.js";
import { centerChromeRow } from "../../ui-core/rendering/pager-chrome.js";
import { viewFullLabel } from "../../ui-core/rendering/view-full.js";
import { layoutWidth } from "../render/measure.js";
import type { InkTheme, ThemeToken } from "../render/ink-theme.js";
import { MAX_TOAST_ROWS } from "./row-budget.js";
import { wrapAnsiLine } from "../render/wrap.js";

const PLATE: Readonly<Record<ToastLevel, ThemeToken>> = {
  success: "successBg",
  warn: "mode",
  error: "failedBg",
  info: "mode",
};

const H_PAD = 2;
const MIN_CLIPPED_TEXT = 8;

function pillInnerWidth(columns: number): number {
  const width = Math.max(1, Math.floor(columns));
  const maxPill = Math.min(width, Math.max(20, Math.min(width - 4, Math.floor(width * 0.85))));
  return Math.max(1, maxPill - H_PAD * 2);
}

export function toastRowsWanted(
  toasts: readonly ToastItem[],
  columns: number,
): number {
  if (toasts.length === 0) return 0;
  const inner = pillInnerWidth(columns);
  let rows = 0;
  for (const toast of toasts) {
    const body = `·  ${toast.message.replace(/\s+/g, " ").trim()}`;
    rows += Math.max(1, Math.min(wrapAnsiLine(body, inner).length, MAX_TOAST_ROWS));
    if (rows >= MAX_TOAST_ROWS) return MAX_TOAST_ROWS;
  }
  return Math.min(rows, MAX_TOAST_ROWS);
}

export interface ToastViewInput {
  readonly ink: InkTheme;
  readonly columns: number;
  readonly allocatedRows: number;
  readonly toasts: readonly ToastItem[];
  readonly viewFull?: { readonly chord: boolean } | undefined;
}

export interface ToastButton {
  readonly id: string;
  readonly row: number;
  readonly left: number;
  readonly width: number;
}

export interface ToastLayout {
  readonly rows: readonly string[];
  readonly buttons: readonly ToastButton[];
}

export function visibleToasts(
  toasts: readonly ToastItem[],
  allocatedRows: number,
): readonly ToastItem[] {
  const rows = Math.max(0, Math.min(Math.floor(allocatedRows), MAX_TOAST_ROWS));
  return toasts.slice(Math.max(0, toasts.length - rows));
}

function levelGlyph(ink: InkTheme, level: ToastLevel): string {
  switch (level) {
    case "success":
      return ink.glyphs.toolOk;
    case "warn":
      return "!";
    case "error":
      return ink.glyphs.toolFailed;
    default:
      return "·";
  }
}

export function toastRows(input: ToastViewInput): readonly string[] {
  return toastLayout(input).rows;
}

export function toastLayout(input: ToastViewInput): ToastLayout {
  const { ink } = input;
  const width = Math.max(1, Math.floor(input.columns));
  const maxPill = Math.min(width, Math.max(20, Math.min(width - 4, Math.floor(width * 0.85))));
  const inner = Math.max(1, maxPill - H_PAD * 2);
  const budget = Math.max(0, Math.min(Math.floor(input.allocatedRows), MAX_TOAST_ROWS));
  if (budget === 0 || input.toasts.length === 0) return { rows: [], buttons: [] };

  const reversed = [...input.toasts].reverse();
  const hiddenCountForLast = (visibleCount: number): number => {
    const hidden = input.toasts.length - visibleCount;
    return hidden;
  };

  const rows: string[] = [];
  const buttons: ToastButton[] = [];
  let usedToasts = 0;

  for (const toast of reversed) {
    if (rows.length >= budget) break;
    usedToasts += 1;
    const hidden = hiddenCountForLast(usedToasts);
    const overflow = hidden > 0 && usedToasts === Math.min(budget, reversed.length) ? ` (+${hidden})` : "";
    const rawBody = `${levelGlyph(ink, toast.level)}  ${toast.message.replace(/\s+/g, " ").trim()}${usedToasts === Math.min(input.toasts.length, budget) && hidden > 0 ? ` (+${hidden})` : ""}`;
    const wrapped = wrapAnsiLine(rawBody, inner);
    const lines = wrapped.length === 0 ? [""] : wrapped;
    const clippedLines = lines.length > 2 ? [...lines.slice(0, 1), clipToWidth(lines.slice(1).join(" "), inner, ink.glyphs.ellipsis)] : lines;
    const displayLines = clippedLines.slice(0, Math.max(1, budget - rows.length));
    const effectiveLines =
      rows.length + displayLines.length > budget
        ? displayLines.slice(0, budget - rows.length)
        : displayLines;
    const clipped = lines.length > effectiveLines.length || toastTruncated(toast);
    const button = clipped && input.viewFull ? viewFullLabel(inner - MIN_CLIPPED_TEXT, input.viewFull) : "";
    const buttonWidth = layoutWidth(button);
    const textWidth = button ? inner - buttonWidth - 1 : inner;

    for (let li = 0; li < effectiveLines.length; li += 1) {
      const line = effectiveLines[li]!;
      const isLastLineOfToast = li === effectiveLines.length - 1;
      const needsOverflow = isLastLineOfToast && usedToasts === Math.min(reversed.length, budget) && hidden > 0 && effectiveLines.length === displayLines.length;
      const counted = needsOverflow && !line.includes(` (+${hidden})`) ? `${line} (+${hidden})` : line;
      const buttonHere = isLastLineOfToast && button !== "";
      const body = counted === line && !buttonHere ? line : clipToWidth(counted, buttonHere ? textWidth : inner, ink.glyphs.ellipsis);
      const text = buttonHere ? `${body.trim()} ${button}` : body;
      const pillWidth = Math.min(maxPill, Math.max(16, layoutWidth(text) + H_PAD * 2));
      const pill = ink.plate(PLATE[toast.level], centerChromeRow(text.trim(), pillWidth));
      const leftPad = Math.max(0, Math.floor((width - pillWidth) / 2));
      const rightPad = Math.max(0, width - pillWidth - leftPad);
      if (buttonHere) {
        const start = leftPad + Math.floor((pillWidth - layoutWidth(text)) / 2);
        buttons.push({ id: toast.id, row: rows.length, left: start + layoutWidth(text) - buttonWidth, width: buttonWidth });
      }
      rows.push(`${" ".repeat(leftPad)}${pill}${" ".repeat(rightPad)}`);
      if (rows.length >= budget) break;
    }
  }

  return { rows, buttons };
}

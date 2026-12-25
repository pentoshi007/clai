import { clipToWidth, padToWidth, sealStyle } from "../render/ansi-text.js";
import type { InkTheme, ThemeToken } from "../render/ink-theme.js";
import { layoutWidth } from "../render/measure.js";

export const DESCRIPTION_MIN_COLUMNS = 68;

export interface ListRowInput {
  readonly ink: InkTheme;
  readonly width: number;
  readonly columns: number;
  readonly label: string;
  readonly description?: string | undefined;
  readonly active: boolean;
  readonly labelToken?: ThemeToken | undefined;
  readonly descriptionToken?: ThemeToken | undefined;
  readonly trailing?: string | undefined;
  readonly marker?: string | undefined;
  readonly markerToken?: ThemeToken | undefined;
}

export function showsDescription(columns: number): boolean {
  return columns >= DESCRIPTION_MIN_COLUMNS;
}

export function listRow(input: ListRowInput): string {
  const { ink } = input;
  const markerText = input.marker ?? (input.active ? `${ink.glyphs.promptMark} ` : "  ");
  const inner = Math.max(1, input.width - layoutWidth(markerText));

  const right =
    input.description && showsDescription(input.columns) ? input.description : "";
  const trailing = input.trailing ?? "";
  const joined = [right, trailing].filter((part) => part !== "").join("  ");
  const tailMax = Math.max(0, Math.floor(inner * 0.6) - 1);
  const tailText = joined === "" || tailMax < 1 ? "" : clipToWidth(joined, tailMax, ink.glyphs.ellipsis);
  const tailWidth = tailText === "" ? 0 : layoutWidth(tailText) + 1;
  const labelWidth = Math.max(1, inner - tailWidth);

  const label = padToWidth(
    clipToWidth(input.label, labelWidth, ink.glyphs.ellipsis),
    labelWidth,
  );
  if (input.active) {
    return ink.selectedRow(`${markerText}${label}${tailText === "" ? "" : ` ${tailText}`}`, input.width);
  }
  const marker = ink.style(markerText, { fg: input.markerToken ?? "inputBorder" });
  const painted = ink.style(label, { fg: input.labelToken ?? "foreground" });
  const tail =
    tailText === ""
      ? ""
      : ink.style(padToWidth(` ${tailText}`, tailWidth), {
          fg: input.descriptionToken ?? "muted",
        });

  return sealStyle(`${marker}${painted}${tail}`);
}

export interface ListSubRowInput {
  readonly ink: InkTheme;
  readonly width: number;
  readonly text: string;
  readonly active: boolean;
  readonly token?: ThemeToken | undefined;
  readonly indent?: number | undefined;
}

export function listSubRow(input: ListSubRowInput): string {
  const { ink } = input;
  const indent = " ".repeat(Math.max(0, input.indent ?? 4));
  const body = padToWidth(
    clipToWidth(`${indent}${input.text}`, input.width, ink.glyphs.ellipsis),
    input.width,
  );
  return sealStyle(ink.style(body, { fg: input.token ?? "muted", bold: input.active }));
}

export function filterRow(ink: InkTheme, width: number, label: string, query: string, token: ThemeToken = "accent"): string {
  const text = padToWidth(
    clipToWidth(`${label}: ${query}`, width, ink.glyphs.ellipsis),
    width,
  );
  return sealStyle(ink.fg(token, text));
}

export function emptyRow(ink: InkTheme, width: number, text = "no matches"): string {
  return sealStyle(ink.fg("muted", clipToWidth(text, width, ink.glyphs.ellipsis)));
}

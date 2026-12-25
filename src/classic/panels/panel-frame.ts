import { clipToWidth, padToWidth, sealStyle } from "../render/ansi-text.js";
import { paintDefaultFg, type InkTheme, type ThemeToken } from "../render/ink-theme.js";
import { layoutWidth } from "../render/measure.js";
import type { LineRange } from "./panel-selection.js";

export interface PanelFrameInput {
  readonly ink: InkTheme;
  readonly columns: number;
  readonly rows: number;
  readonly title: string;
  readonly counter?: string | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly hints?: readonly string[] | undefined;
  readonly status?: string | undefined;
  readonly borderColor?: ThemeToken | undefined;
  readonly titleColor?: ThemeToken | undefined;
  readonly titlePlate?: ThemeToken | undefined;
  readonly metaColor?: ThemeToken | undefined;
  readonly hintColor?: ThemeToken | undefined;
  readonly statusColor?: ThemeToken | undefined;
  readonly body: readonly string[];
  readonly scroll?: { readonly lines: readonly string[]; readonly offset: number } | undefined;
  readonly source?: string | undefined;
  readonly decorations?: readonly LineRange[] | undefined;
}

export interface PanelFrameRows {
  readonly rows: readonly string[];
  readonly bodyHeight: number;
  readonly bodyWidth: number;
}

export function panelBodyHeight(rows: number): number {
  return Math.max(0, rows < 3 ? rows : rows - 2);
}

export function panelBodyWidth(columns: number): number {
  return Math.max(1, Math.floor(columns) < 5 ? Math.floor(columns) : Math.floor(columns) - 4);
}

export function panelBodyOrigin(columns: number, rows: number): { readonly left: number; readonly top: number } {
  return columns < 5 || rows < 3 ? { left: 0, top: 0 } : { left: 2, top: 1 };
}

function statusBody(status: string | undefined, width: number): string {
  return status && layoutWidth(status) + 16 <= width ? ` ${status} ` : "";
}

export function panelStatusColumns(
  columns: number,
  rows: number,
  status: string | undefined,
): { readonly left: number; readonly width: number } | undefined {
  const width = Math.max(1, Math.floor(columns));
  if (width < 5 || rows < 3) return undefined;
  const body = statusBody(status, width);
  if (body === "") return undefined;
  return { left: width - layoutWidth(body), width: layoutWidth(status ?? "") };
}

export function panelFrameRows(input: PanelFrameInput): PanelFrameRows {
  const ink = input.ink;
  const glyphs = ink.glyphs;
  const token: ThemeToken = input.borderColor ?? "inputBorder";
  const width = Math.max(1, Math.floor(input.columns));
  const bodyWidth = panelBodyWidth(width);
  const bodyHeight = panelBodyHeight(input.rows);
  if (width < 5 || input.rows < 3) {
    return {
      rows: input.body.slice(0, Math.max(0, input.rows)).map((row) => padToWidth(row, width)),
      bodyHeight,
      bodyWidth,
    };
  }
  const paint = (text: string): string => ink.fg(token, text);

  const head = input.title === "" ? "" : ` ${input.title} `;
  const tailParts = [
    ...(input.tags ?? []).map((tag) => `${tag} `),
    ...(input.counter === undefined ? [] : [`${input.counter} `]),
  ];
  const tail = tailParts.join("");
  const fillWidth = Math.max(
    1,
    width - 2 - layoutWidth(head) - layoutWidth(tail),
  );
  const clippedHead = clipToWidth(head, Math.max(0, width - 3), glyphs.ellipsis);
  const headText = input.titlePlate
    ? ink.style(clippedHead, { fg: "background", bg: input.titlePlate, bold: true })
    : ink.fg(input.titleColor ?? token, clippedHead);
  const roomForTail = Math.max(0, width - 2 - layoutWidth(clippedHead) - fillWidth);
  const clippedTail = clipToWidth(tail, roomForTail, "");
  const tailText = clippedTail === "" ? "" : ink.fg(input.metaColor ?? token, clippedTail);
  const top = sealStyle(
    `${paint(glyphs.boxTopLeft)}${headText}${paint(glyphs.rule.repeat(fillWidth))}${tailText}${paint(glyphs.boxTopRight)}`,
  );

  const status = statusBody(input.status, width);
  const statusWidth = layoutWidth(status);
  const statusText = status === "" ? "" : input.statusColor ? ink.fg(input.statusColor, status) : status;
  const hintText = (input.hints ?? []).join(` ${glyphs.separator} `);
  const hintBudget = Math.max(0, width - 5 - statusWidth);
  const hintBody =
    hintText === "" || width < 4
      ? ""
      : ` ${clipToWidth(hintText, hintBudget, glyphs.ellipsis)} `;
  const bottomFill = Math.max(0, width - 2 - layoutWidth(hintBody) - statusWidth);
  const bottom = sealStyle(
    `${paint(glyphs.boxBottomLeft)}${ink.fg(input.hintColor ?? "muted", hintBody)}${paint(glyphs.rule.repeat(bottomFill))}${statusText}${paint(glyphs.boxBottomRight)}`,
  );

  const side = paint(glyphs.boxVertical);
  const body: string[] = [];
  for (let index = 0; index < bodyHeight; index += 1) {
    const content = input.body[index] ?? "";
    const cell = padToWidth(content, bodyWidth);
    body.push(sealStyle(`${side} ${paintDefaultFg(ink, cell)} ${side}`));
  }

  return {
    rows: bodyHeight === 0 ? [] : [top, ...body, bottom],
    bodyHeight,
    bodyWidth: Math.max(1, bodyWidth),
  };
}

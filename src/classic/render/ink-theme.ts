import { Chalk, type ChalkInstance } from "chalk";
import chalk from "chalk";
import type { ColorMode } from "../../app/ports/terminal-port.js";
import type { ThemeHint } from "../../ui-core/bootstrap/capabilities.js";
import type { Theme } from "../../ui-core/rendering/theme.js";
import { colorHex, themeFor } from "../../ui-core/rendering/theme.js";
import { type Glyphs, glyphsFor } from "./glyphs.js";
import { nearestAnsi16, nearestAnsi256 } from "../../ui-core/rendering/ansi-palette.js";
import { padToWidth, reopenAfterResets, sealStyle } from "./ansi-text.js";
import type { Identity } from "../../identity.js";

export type ThemeToken = keyof Theme;

const CHALK_LEVEL: Record<ColorMode, 0 | 1 | 2 | 3> = {
  none: 0,
  "16": 1,
  "256": 2,
  truecolor: 3,
};

const HUE_TOKENS: ReadonlySet<ThemeToken> = new Set<ThemeToken>(["diffAddBg", "diffDelBg"]);

export interface TextStyle {
  readonly fg?: ThemeToken | undefined;
  readonly bg?: ThemeToken | undefined;
  readonly bold?: boolean | undefined;
  readonly dim?: boolean | undefined;
  readonly italic?: boolean | undefined;
  readonly inverse?: boolean | undefined;
  readonly underline?: boolean | undefined;
}

export interface InkTheme {
  readonly theme: Theme;
  readonly colorMode: ColorMode;
  readonly unicode: boolean;
  readonly italicOk: boolean;
  readonly richColor: boolean;
  readonly washColor: boolean;
  readonly glyphs: Glyphs;
  inkColor(token: ThemeToken): string | undefined;
  style(text: string, style: TextStyle): string;
  fg(token: ThemeToken, text: string): string;
  hex(color: string, text: string): string;
  bold(text: string): string;
  dim(text: string): string;
  inverse(text: string): string;
  plate(token: ThemeToken, text: string): string;
  band(text: string, width: number, spec: TextStyle): string;
  selectedRow(text: string, width: number): string;
}

export interface InkThemeInput {
  readonly themeHint: ThemeHint;
  readonly colorMode: ColorMode;
  readonly unicode: boolean;
  readonly italic?: boolean | undefined;
  readonly identity?: Identity | undefined;
}

export function createInkTheme(input: InkThemeInput): InkTheme {
  const theme = themeFor(input.themeHint, input.identity);
  const level = CHALK_LEVEL[input.colorMode];
  const paint: ChalkInstance = new Chalk({ level });
  const colored = level > 0;
  const italicOk = input.italic ?? input.unicode;

  const foreground = (chain: ChalkInstance, color: string): ChalkInstance => {
    if (level === 3) return chain.hex(color);
    if (level === 2) return chain.ansi256(nearestAnsi256(color));
    return chain[nearestAnsi16(color)];
  };

  const background = (chain: ChalkInstance, token: ThemeToken): ChalkInstance => {
    const color = theme[token];
    if (typeof color !== "string") return chain;
    if (level === 3) return chain.bgHex(color);
    if (level === 2) return chain.bgAnsi256(nearestAnsi256(color, HUE_TOKENS.has(token)));
    const name = nearestAnsi16(color, true);
    return chain[`bg${name[0]!.toUpperCase()}${name.slice(1)}` as keyof ChalkInstance] as ChalkInstance;
  };

  const style = (text: string, spec: TextStyle): string => {
    if (text.length === 0) return text;
    let chain = paint;
    if (colored && spec.bg) chain = background(chain, spec.bg);
    if (colored && spec.fg) chain = foreground(chain, colorHex(theme[spec.fg]));
    if (spec.bold) chain = chain.bold;
    if (spec.dim) chain = chain.dim;
    if (spec.italic && italicOk) chain = chain.italic;
    if (spec.underline) chain = chain.underline;
    if (spec.inverse) chain = chain.inverse;
    return sealStyle(chain(text));
  };

  const band = (text: string, width: number, spec: TextStyle): string => {
    const body = padToWidth(text, width);
    const probe = style("X", spec);
    const open = probe.slice(0, Math.max(0, probe.indexOf("X")));
    if (open === "") return body;
    return sealStyle(`${open}${reopenAfterResets(body, open)}`);
  };

  const richColor = input.colorMode === "truecolor" || input.colorMode === "256";
  const selectedSpec: TextStyle = richColor
    ? { bg: "chipTeal", fg: "white", bold: true }
    : { inverse: true, bold: true };

  return {
    theme,
    colorMode: input.colorMode,
    unicode: input.unicode,
    italicOk,
    richColor,
    washColor: input.colorMode === "truecolor" || input.colorMode === "256",
    glyphs: glyphsFor(input.unicode),
    inkColor: (token) => {
      const color = theme[token];
      return colored && typeof color === "string" ? color : undefined;
    },
    style,
    fg: (token, text) => style(text, { fg: token }),
    hex: (color, text) =>
      text.length === 0 || !colored ? text : sealStyle(foreground(paint, color)(text)),
    bold: (text) => style(text, { bold: true }),
    dim: (text) => style(text, { dim: true }),
    inverse: (text) => style(text, { inverse: true }),
    plate: (token, text) => style(text, { bg: token, fg: "white", bold: true }),
    band,
    selectedRow: (text, width) => band(text, width, selectedSpec),
  };
}


export function paintDefaultFg(
  ink: InkTheme,
  text: string,
  token: ThemeToken = "foreground",
): string {
  if (ink.colorMode === "none" || text.trim().length === 0) return text;
  const probe = ink.fg(token, "\u0000");
  const open = probe.slice(0, probe.indexOf("\u0000"));
  if (open === "") return text;
  const reopened = reopenAfterResets(text, open);
  const body = reopened.endsWith(open) ? reopened.slice(0, -open.length) : reopened;
  return sealStyle(`${open}${body}`);
}

export function withColorMode<T>(mode: ColorMode, render: () => T): T {
  const level = CHALK_LEVEL[mode];
  const previous = chalk.level;
  if (previous === level) return render();
  chalk.level = level;
  try {
    return render();
  } finally {
    chalk.level = previous;
  }
}

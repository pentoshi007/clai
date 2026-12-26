import type { ChalkInstance } from "chalk";
import { ANSI_SGR_RGB, nearestAnsi16, nearestAnsi256 } from "../ansi-palette.js";
import { colorHex, type Theme, type ThemeColorToken } from "../theme.js";

const SGR_CODE = { green: 32, magenta: 35, cyan: 36 } as const;

export type MarkdownTone = keyof typeof SGR_CODE;

const THEME_TOKENS: Partial<Record<MarkdownTone, ThemeColorToken>> = {
  magenta: "magenta",
  cyan: "markdownHighlight",
};

const cache = new WeakMap<ChalkInstance, { level: number; tones: Map<string, ChalkInstance> }>();
const themeIds = new WeakMap<Theme, number>();
let nextThemeId = 1;

function themeId(theme: Theme): number {
  const cached = themeIds.get(theme);
  if (cached !== undefined) return cached;
  const id = nextThemeId;
  nextThemeId += 1;
  themeIds.set(theme, id);
  return id;
}

function cachedTone(
  paint: ChalkInstance,
  key: string,
  create: () => ChalkInstance,
): ChalkInstance {
  let entry = cache.get(paint);
  if (!entry || entry.level !== paint.level) {
    entry = { level: paint.level, tones: new Map() };
    cache.set(paint, entry);
  }
  let painted = entry.tones.get(key);
  if (!painted) {
    painted = create();
    entry.tones.set(key, painted);
  }
  return painted;
}

function themedTone(
  paint: ChalkInstance,
  name: MarkdownTone,
  theme: Theme,
): ChalkInstance {
  const token = THEME_TOKENS[name]!;
  const color = colorHex(theme[token]);
  return cachedTone(paint, `theme:${themeId(theme)}:${name}`, () => {
    if (paint.level >= 3) return paint.hex(color);
    if (paint.level === 2) return paint.ansi256(nearestAnsi256(color));
    if (paint.level === 1) return paint[nearestAnsi16(color)];
    return paint;
  });
}

export function tone(
  paint: ChalkInstance,
  name: MarkdownTone,
  theme?: Theme | undefined,
): ChalkInstance {
  if (theme && THEME_TOKENS[name]) return themedTone(paint, name, theme);
  if (paint.level < 2) return paint[name];
  return cachedTone(paint, `ansi:${name}`, () =>
    paint.rgb(...ANSI_SGR_RGB[SGR_CODE[name]]!));
}

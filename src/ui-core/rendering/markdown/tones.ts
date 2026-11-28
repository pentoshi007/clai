import type { ChalkInstance } from "chalk";
import { ANSI_SGR_RGB } from "../ansi-palette.js";

const SGR_CODE = { green: 32, magenta: 35, cyan: 36 } as const;

export type MarkdownTone = keyof typeof SGR_CODE;

const cache = new WeakMap<ChalkInstance, { level: number; tones: Map<MarkdownTone, ChalkInstance> }>();

export function tone(paint: ChalkInstance, name: MarkdownTone): ChalkInstance {
  if (paint.level < 2) return paint[name];
  let entry = cache.get(paint);
  if (!entry || entry.level !== paint.level) {
    entry = { level: paint.level, tones: new Map() };
    cache.set(paint, entry);
  }
  let painted = entry.tones.get(name);
  if (!painted) {
    painted = paint.rgb(...ANSI_SGR_RGB[SGR_CODE[name]]!);
    entry.tones.set(name, painted);
  }
  return painted;
}

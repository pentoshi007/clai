import { graphemes } from "./text-width.js";
import type { PickerOption } from "./picker-filter.js";
import type { Theme } from "./theme.js";

export const PICKER_CURRENT_SUFFIX = " · current";

export interface AccentSegment {
  readonly text: string;
  readonly fg: string;
  readonly bold: boolean;
}

const channels = (hex: string): [number, number, number] => {
  const value = hex.replace("#", "");
  const full = value.length === 3 ? value.split("").map((char) => char + char).join("") : value.padEnd(6, "0").slice(0, 6);
  return [0, 2, 4].map((offset) => Number.parseInt(full.slice(offset, offset + 2), 16) || 0) as [number, number, number];
};

const mix = (from: string, to: string, amount: number): string => {
  const a = channels(from);
  const b = channels(to);
  return `#${a.map((channel, index) => Math.round(channel + (b[index]! - channel) * amount).toString(16).padStart(2, "0")).join("")}`;
};

export function ultraGlow(text: string, theme: Pick<Theme, "aqua" | "aquaLight" | "white">): readonly AccentSegment[] {
  const chars = Array.from(graphemes.segment(text), part => part.segment);
  const shine = mix(theme.aquaLight, theme.white, 0.55);
  return chars.map((char, index) => {
    const position = chars.length > 1 ? index / (chars.length - 1) : 0.5;
    const distance = Math.abs(position - 0.5) * 2;
    const base = mix(theme.aqua, theme.aquaLight, position);
    return { text: char, fg: mix(shine, base, Math.min(1, distance * 1.25)), bold: true };
  });
}

export function hasUltraEffect(option: PickerOption | undefined): boolean {
  return option?.effect === "ultra";
}

export function splitCurrentMarker(text: string, option: PickerOption | undefined): { readonly label: string; readonly current: string; readonly rest: string } {
  if (!option?.active) return { label: text, current: "", rest: "" };
  const index = text.indexOf(PICKER_CURRENT_SUFFIX);
  if (index < 0) return { label: text, current: "", rest: "" };
  return { label: text.slice(0, index), current: PICKER_CURRENT_SUFFIX, rest: text.slice(index + PICKER_CURRENT_SUFFIX.length) };
}

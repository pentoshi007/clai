import type { ColorInput } from "@opentui/core";
import { colorHex, type Theme, type ThemeColor } from "../../ui-core/rendering/theme.js";

/**
 * Paints the theme colour itself rather than the terminal's default
 * background, so the app is solid black (or the light theme's white)
 * whatever background the host terminal uses.
 */
export function bgColor(color: ThemeColor): ColorInput {
  return colorHex(color);
}

export function optionRowBackground(theme: Theme, index: number, focused: boolean, hovered = false): ColorInput {
  if (focused) return theme.chipTeal;
  if (hovered) return theme.chip;
  return index % 2 === 0 ? bgColor(theme.background) : theme.rowB;
}

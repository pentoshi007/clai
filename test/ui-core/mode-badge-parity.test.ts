import { describe, expect, it } from "vitest";
import { composerTopBorder } from "../../src/classic/chrome/Composer.js";
import { composerFrame } from "../../src/classic/chrome/composer-frame.js";
import { composerTopBorderParts } from "../../src/ui-core/composer/composer-gutter.js";
import { displayWidth } from "../../src/classic/render/measure.js";
import { plainText } from "../../src/classic/render/ansi-text.js";
import { createInkTheme } from "../../src/classic/render/ink-theme.js";
import { renderIntroHeaderLines } from "../../src/ui-core/rendering/intro-header.js";
import {
  colorHex,
  composerBorderToken,
  modeBadgeToken,
  themeFor,
} from "../../src/ui-core/rendering/theme.js";
import type { Mode } from "../../src/types.js";

const MODES: readonly Mode[] = ["agent", "ask", "plan"];

const theme = themeFor("dark");
const ink = createInkTheme({ themeHint: "dark", colorMode: "truecolor", unicode: true });

function rgbCodes(hex: string): string {
  return [1, 3, 5].map((offset) => parseInt(hex.slice(offset, offset + 2), 16)).join(";");
}

function backgroundSequence(hex: string): string {
  return `\x1b[48;2;${rgbCodes(hex)}m`;
}

function foregroundSequence(hex: string): string {
  return `\x1b[38;2;${rgbCodes(hex)}m`;
}

function introBadgeLine(mode: Mode): string {
  const lines = renderIntroHeaderLines({
    width: 120,
    version: "1.2.3",
    mode,
    provider: "openrouter",
    model: "example/model",
    permissions: "default",
    workdir: "~/project",
    variant: "high",
    theme,
  });
  return lines.find((line) => line.includes(`${mode.toUpperCase()} MODE`))!;
}

describe("mode badge colors", () => {
  it("assigns a distinct color to every mode", () => {
    const colors = new Set(MODES.map((mode) => theme[modeBadgeToken(mode)]));
    expect(colors.size).toBe(MODES.length);
  });

  it("falls back to the agent color for unknown modes without reading inherited keys", () => {
    for (const mode of ["unknown", "constructor", "__proto__", ""]) {
      expect(modeBadgeToken(mode)).toBe(modeBadgeToken("agent"));
      expect(composerBorderToken(mode)).toBe(composerBorderToken("agent"));
    }
  });

  it.each(["dark", "light"] as const)("assigns distinct composer border colors for every mode in %s theme", (hint) => {
    const palette = themeFor(hint);
    const colors = new Set(MODES.map((mode) => colorHex(palette[composerBorderToken(mode)])));
    expect(colors.size).toBe(MODES.length);
    expect(palette[composerBorderToken("agent")]).toBe(palette.inputBorder);
  });

  it.each(MODES)("omits the %s badge from the composer top border and paints the border with the mode color", (mode) => {
    const badgeBg = backgroundSequence(colorHex(theme[modeBadgeToken(mode)]));
    const borderFg = foregroundSequence(colorHex(theme[composerBorderToken(mode)]));
    for (const phase of ["idle", "running", "suspended"] as const) {
      const frame = composerFrame({
        columns: 80,
        allocatedRows: 3,
        text: "",
        mode,
        phase,
        followUpMode: "steer",
        unicode: true,
        metaLabel: "openrouter · example/model · default",
        themeHint: "dark",
      });
      const border = composerTopBorder(ink, frame);
      const expectedMeta =
        phase === "running"
          ? "Tab to queue · openrouter · example/model · default"
          : "openrouter · example/model · default";
      const expectedPlain = `${"━".repeat(80 - expectedMeta.length - 4)} ${expectedMeta} ━━`;
      expect(border).not.toContain(badgeBg);
      expect(border).toContain(`${borderFg}━`);
      expect(plainText(border)).toBe(expectedPlain);
      expect(plainText(border)).not.toMatch(/ (agent|ask|plan) /i);
      expect(frame.markColor).toBe(phase === "suspended" ? "muted" : composerBorderToken(mode));
      expect(displayWidth(border)).toBe(80);
    }
    expect(introBadgeLine(mode)).toContain(badgeBg);
  });

  it.each(["ask", "plan"] as const)("uses the light theme border color for %s in classic", (mode) => {
    const lightTheme = themeFor("light");
    const lightInk = createInkTheme({ themeHint: "light", colorMode: "truecolor", unicode: true });
    const frame = composerFrame({
      columns: 80,
      allocatedRows: 3,
      text: "",
      mode,
      phase: "idle",
      unicode: true,
      themeHint: "light",
    });
    const expectedHex = colorHex(lightTheme[composerBorderToken(mode)]);
    expect(frame.borderColor).toBe(expectedHex);
    expect(composerTopBorder(lightInk, frame)).toContain(`${foregroundSequence(expectedHex)}━`);
  });

  it.each(["dark", "light"] as const)("assigns distinct hacker composer border colors for every mode in %s theme", (hint) => {
    const palette = themeFor(hint, "hacker");
    const colors = new Set(MODES.map((mode) => colorHex(palette[composerBorderToken(mode)])));
    expect(colors.size).toBe(MODES.length);
    expect(palette[composerBorderToken("agent")]).toBe(palette.inputBorder);
    expect(colorHex(palette.inputBorder)).not.toBe(colorHex(themeFor(hint, "developer").inputBorder));
  });

  it.each(MODES)("paints the hacker composer border and intro badge with the orange palette for %s", (mode) => {
    const hackerTheme = themeFor("dark", "hacker");
    const frame = composerFrame({
      columns: 80,
      allocatedRows: 3,
      text: "",
      mode,
      phase: "idle",
      unicode: true,
      metaLabel: "openrouter · example/model · default",
      themeHint: "dark",
      identity: "hacker",
    });
    const borderHex = colorHex(hackerTheme[composerBorderToken(mode)]);
    expect(frame.borderColor).toBe(borderHex);
    const border = composerTopBorder(ink, frame);
    expect(border).toContain(`${foregroundSequence(borderHex)}━`);
    const lines = renderIntroHeaderLines({
      width: 120,
      version: "1.2.3",
      mode,
      provider: "openrouter",
      model: "example/model",
      permissions: "default",
      workdir: "~/project",
      variant: "high",
      theme: hackerTheme,
      identity: "hacker",
    });
    const badgeLine = lines.find((line) => line.includes(`${mode.toUpperCase()} MODE`))!;
    expect(badgeLine).toContain(backgroundSequence(colorHex(hackerTheme[modeBadgeToken(mode)])));
  });

  it("keeps exact top-border width across narrow and wide terminals", () => {
    const ascii = createInkTheme({ themeHint: "dark", colorMode: "none", unicode: false });
    for (const columns of [0, 5, 10, 14, 24, 40, 80, 120]) {
      const parts = composerTopBorderParts(columns, "openrouter · example/model · default");
      expect(parts.leftRules + parts.metaLabel.length + parts.rightRules).toBe(columns);
      const frame = composerFrame({
        columns: Math.max(1, columns),
        allocatedRows: 3,
        text: "",
        mode: "agent",
        phase: "idle",
        unicode: true,
        metaLabel: "openrouter · example/model · default",
      });
      if (columns > 0) {
        expect(displayWidth(composerTopBorder(ink, frame))).toBe(columns);
        expect(displayWidth(composerTopBorder(ascii, { ...frame, unicode: false }))).toBe(columns);
      }
    }
  });

  it("drops wide-character meta cleanly without overflowing the top border", () => {
    const parts = composerTopBorderParts(24, "界".repeat(20));
    expect(parts.leftRules + displayWidth(parts.metaLabel) + parts.rightRules).toBe(24);
  });
});

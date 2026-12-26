import chalk from "chalk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SessionUsageLedger } from "../../src/app/controllers/session-usage-ledger.js";
import { composerTopBorder } from "../../src/classic/chrome/Composer.js";
import { composerFrame } from "../../src/classic/chrome/composer-frame.js";
import { FeedBlockCache, buildFeedBlocks } from "../../src/classic/feed/feed-blocks.js";
import { panelFrameRows } from "../../src/classic/panels/panel-frame.js";
import { scopeInitialState, scopeView } from "../../src/classic/panels/scope-panel.js";
import { createInkTheme } from "../../src/classic/render/ink-theme.js";
import type { Identity } from "../../src/identity.js";
import type { TokenUsage } from "../../src/llm/token-usage.js";
import {
  ANSI_SGR_RGB,
  nearestAnsi16,
  nearestAnsi256,
  type AnsiColorName,
} from "../../src/ui-core/rendering/ansi-palette.js";
import { renderExitSummary } from "../../src/ui-core/rendering/exit-summary.js";
import { renderMarkdownLines } from "../../src/ui-core/rendering/render-markdown-lines.js";
import { renderIntroHeaderLines } from "../../src/ui-core/rendering/intro-header.js";
import {
  brandHex,
  ORANGE_PALETTE,
  colorHex,
  themeFor,
  type ThemeColorToken,
} from "../../src/ui-core/rendering/theme.js";
import {
  WORDMARK_RAMPS,
  renderWordmark,
} from "../../src/ui-core/rendering/wordmark.js";
import { feedView, scriptedTurn } from "../classic/feed/fixture.js";

const BRAND_TOKENS = [
  "aqua",
  "aquaLight",
  "border",
  "modalBorder",
  "inputBorder",
  "cyan",
  "markdownHighlight",
  "chipTeal",
  "toastBg",
  "accent",
  "toolOutput",
] as const satisfies readonly ThemeColorToken[];

const ACCENT_TOKENS = [
  "magenta",
  "spinner",
  "current",
  "currentSelected",
  "chipIndigo",
  "askBorder",
] as const satisfies readonly ThemeColorToken[];

const ACCENT_COLORS: Readonly<Record<"dark" | "light", Readonly<Record<(typeof ACCENT_TOKENS)[number], string>>>> = {
  dark: {
    magenta: ORANGE_PALETTE.orange,
    spinner: ORANGE_PALETTE.orangeLight,
    current: ORANGE_PALETTE.orange,
    currentSelected: ORANGE_PALETTE.orangeCream,
    chipIndigo: ORANGE_PALETTE.orangeDeep,
    askBorder: ORANGE_PALETTE.orangeLight,
  },
  light: {
    magenta: ORANGE_PALETTE.orange,
    spinner: ORANGE_PALETTE.orangeDeep,
    current: ORANGE_PALETTE.orange,
    currentSelected: ORANGE_PALETTE.orangeCream,
    chipIndigo: ORANGE_PALETTE.orangeDeep,
    askBorder: ORANGE_PALETTE.orangePale,
  },
};

const THINKING_TOKENS = ["thinking", "thinkingDim", "thinkingBg"] as const satisfies readonly ThemeColorToken[];

const THINKING_COLORS: Readonly<Record<"dark" | "light", Readonly<Record<(typeof THINKING_TOKENS)[number], string>>>> = {
  dark: {
    thinking: "#A78BFA",
    thinkingDim: "#8B79C4",
    thinkingBg: "#140F1C",
  },
  light: {
    thinking: "#7c3aed",
    thinkingDim: "#9a72e0",
    thinkingBg: "#F5F0FF",
  },
};

const DEVELOPER_BRAND: Readonly<Record<"dark" | "light", Readonly<Record<(typeof BRAND_TOKENS)[number], string>>>> = {
  dark: {
    aqua: "#2EEBFF",
    aquaLight: "#67E8F9",
    border: "#22D3EE",
    modalBorder: "#22D3EE",
    inputBorder: "#2EEBFF",
    cyan: "#67E8F9",
    markdownHighlight: "#11A8CD",
    chipTeal: "#0E7490",
    toastBg: "#155E75",
    accent: "#5cc8ff",
    toolOutput: "#7DD3FC",
  },
  light: {
    aqua: "#0891B2",
    aquaLight: "#22D3EE",
    border: "#0891B2",
    modalBorder: "#0891B2",
    inputBorder: "#06B6D4",
    cyan: "#0891b2",
    markdownHighlight: "#11A8CD",
    chipTeal: "#0e7490",
    toastBg: "#155E75",
    accent: "#0969da",
    toolOutput: "#0369a1",
  },
};

const HACKER_BRAND: Readonly<Record<"dark" | "light", Readonly<Record<(typeof BRAND_TOKENS)[number], string>>>> = {
  dark: {
    aqua: ORANGE_PALETTE.orange,
    aquaLight: ORANGE_PALETTE.orangeLight,
    border: ORANGE_PALETTE.orange,
    modalBorder: ORANGE_PALETTE.orange,
    inputBorder: ORANGE_PALETTE.orange,
    cyan: ORANGE_PALETTE.orangeLight,
    markdownHighlight: ORANGE_PALETTE.orange,
    chipTeal: ORANGE_PALETTE.orangeDeep,
    toastBg: ORANGE_PALETTE.orangeDark,
    accent: ORANGE_PALETTE.orange,
    toolOutput: ORANGE_PALETTE.orangeLight,
  },
  light: {
    aqua: ORANGE_PALETTE.orange,
    aquaLight: ORANGE_PALETTE.orangePale,
    border: ORANGE_PALETTE.orange,
    modalBorder: ORANGE_PALETTE.orange,
    inputBorder: ORANGE_PALETTE.orange,
    cyan: ORANGE_PALETTE.orange,
    markdownHighlight: ORANGE_PALETTE.orange,
    chipTeal: ORANGE_PALETTE.orangeDeep,
    toastBg: ORANGE_PALETTE.orangeDark,
    accent: ORANGE_PALETTE.orange,
    toolOutput: ORANGE_PALETTE.orange,
  },
};

const HINTS = ["dark", "light"] as const;

function rgbCodes(hex: string): string {
  return [1, 3, 5].map((offset) => parseInt(hex.slice(offset, offset + 2), 16)).join(";");
}

function foregroundSequence(hex: string): string {
  return `\x1b[38;2;${rgbCodes(hex)}m`;
}

function backgroundSequence(hex: string): string {
  return `\x1b[48;2;${rgbCodes(hex)}m`;
}

function ansi256Rgb(index: number): readonly [number, number, number] {
  const levels = [0, 95, 135, 175, 215, 255] as const;
  const offset = index - 16;
  return [
    levels[Math.floor(offset / 36)]!,
    levels[Math.floor(offset / 6) % 6]!,
    levels[offset % 6]!,
  ];
}

function isWarm(rgb: readonly [number, number, number]): boolean {
  return rgb[0] > rgb[1] && rgb[0] > rgb[2];
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5]
    .map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255)
    .map((value) => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(a: string, b: string): number {
  const first = luminance(colorHex(a));
  const second = luminance(colorHex(b));
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

const SGR_BY_COLOR: Readonly<Record<"red" | "redBright" | "cyan" | "cyanBright", number>> = {
  red: 31,
  redBright: 91,
  cyan: 36,
  cyanBright: 96,
};

function usageReport() {
  const ledger = new SessionUsageLedger();
  const usage: TokenUsage = {
    promptTokens: 1200,
    completionTokens: 340,
    totalTokens: 1540,
    exact: true,
  };
  ledger.record(usage, "openai", "gpt-5.4-mini");
  return ledger.report();
}

function exitSummary(identity: Identity, themeHint: "dark" | "light"): string {
  return renderExitSummary({
    usage: usageReport(),
    sessionId: "sess-identity-theme",
    messages: 8,
    cwd: "/tmp/project",
    durationMs: 95_000,
    resumable: true,
    width: 100,
    color: true,
    unicode: true,
    identity,
    themeHint,
  });
}

function introHeader(identity: Identity, themeHint: "dark" | "light"): string {
  return renderIntroHeaderLines({
    width: 120,
    version: "1.2.3",
    mode: "agent",
    provider: "openrouter",
    model: "example/model",
    permissions: "default",
    workdir: "~/project",
    variant: "high",
    theme: themeFor(themeHint, identity),
    identity,
  }).join("\n");
}

function scopePanel(identity: Identity, themeHint: "dark" | "light"): string {
  const ink = createInkTheme({ themeHint, colorMode: "truecolor", unicode: true, identity });
  const state = scopeInitialState({ initialTargets: ["https://app.example"] });
  return panelFrameRows(scopeView({ ink, state, columns: 80, rows: 12 })).rows.join("\n");
}

function composerBorder(identity: Identity, themeHint: "dark" | "light"): string {
  const ink = createInkTheme({ themeHint, colorMode: "truecolor", unicode: true, identity });
  const frame = composerFrame({
    columns: 80,
    allocatedRows: 3,
    text: "",
    mode: "agent",
    phase: "idle",
    unicode: true,
    metaLabel: "openrouter · example/model · default",
    themeHint,
    identity,
  });
  return composerTopBorder(ink, frame);
}

describe("identity theme parity", () => {
  const previousLevel = chalk.level;
  beforeAll(() => {
    chalk.level = 3;
  });
  afterAll(() => {
    chalk.level = previousLevel;
  });

  it("pins the shared orange palette hexes", () => {
    expect(ORANGE_PALETTE).toEqual({
      orange: "#D77757",
      orangeMid: "#E2886C",
      orangeLight: "#EB9F7F",
      orangePale: "#F59575",
      orangeDeep: "#B85532",
      orangeDark: "#8F3F22",
      orangeCream: "#FFE7DD",
    });
  });

  it.each(HINTS)("developer %s theme keeps the exact Aqua brand hexes", (hint) => {
    const theme = themeFor(hint, "developer");
    for (const token of BRAND_TOKENS) {
      expect(theme[token], `${hint} developer ${token}`).toBe(DEVELOPER_BRAND[hint][token]);
    }
    expect(brandHex(hint, "developer")).toBe(DEVELOPER_BRAND[hint].aqua);
  });

  it.each(HINTS)("hacker %s theme swaps every brand token to the orange palette", (hint) => {
    const theme = themeFor(hint, "hacker");
    for (const token of BRAND_TOKENS) {
      expect(theme[token], `${hint} hacker ${token}`).toBe(HACKER_BRAND[hint][token]);
    }
    expect(brandHex(hint, "hacker")).toBe(HACKER_BRAND[hint].aqua);
  });

  it.each(HINTS)("paints every purple-family accent in both identities with the orange palette for %s", (hint) => {
    for (const identity of ["developer", "hacker"] as const) {
      const theme = themeFor(hint, identity);
      for (const token of ACCENT_TOKENS) {
        expect(theme[token], `${hint} ${identity} ${token}`).toBe(ACCENT_COLORS[hint][token]);
      }
    }
  });

  it.each(HINTS)("keeps the thinking block palette unchanged in both identities for %s", (hint) => {
    for (const identity of ["developer", "hacker"] as const) {
      const theme = themeFor(hint, identity);
      for (const token of THINKING_TOKENS) {
        expect(theme[token], `${hint} ${identity} ${token}`).toBe(THINKING_COLORS[hint][token]);
      }
    }
  });

  it.each(HINTS)("paints markdown highlights with the identity palette for %s", (hint) => {
    const source = "`code` [link](https://example.test) - item\n\n## Heading";
    for (const identity of ["developer", "hacker"] as const) {
      const theme = themeFor(hint, identity);
      const rendered = renderMarkdownLines(source, {
        width: 80,
        stripOuterIndent: true,
        theme,
        colorMode: "truecolor",
      }).join("\n");
      const highlight = identity === "developer" ? "#11A8CD" : ORANGE_PALETTE.orange;
      expect(theme.markdownHighlight, `${hint} ${identity}`).toBe(highlight);
      expect(rendered, `${hint} ${identity} highlight`).toContain(foregroundSequence(highlight));
      expect(rendered, `${hint} ${identity} heading`).toContain(foregroundSequence(colorHex(theme.magenta)));
    }
  });

  it.each(HINTS)("keeps hacker %s chip backgrounds readable with white text", (hint) => {
    const theme = themeFor(hint, "hacker");
    expect(contrastRatio(theme.chipTeal, theme.white)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(HINTS)("keeps %s toast backgrounds readable with white text in both identities", (hint) => {
    for (const identity of ["developer", "hacker"] as const) {
      const theme = themeFor(hint, identity);
      expect(contrastRatio(theme.toastBg, theme.white), `${hint} ${identity} toastBg`).toBeGreaterThanOrEqual(7);
    }
  });

  it.each(HINTS)("hacker %s theme leaves every non-brand token identical to developer", (hint) => {
    const developer = themeFor(hint, "developer");
    const hacker = themeFor(hint, "hacker");
    const brand = new Set<string>(BRAND_TOKENS);
    for (const token of Object.keys(developer) as ThemeColorToken[]) {
      if (brand.has(token)) {
        expect(hacker[token], `${hint} ${token}`).not.toEqual(developer[token]);
      } else {
        expect(hacker[token], `${hint} ${token}`).toEqual(developer[token]);
      }
    }
  });

  it("returns frozen per-identity singletons and defaults to developer", () => {
    expect(themeFor("dark")).toBe(themeFor("dark", "developer"));
    expect(themeFor("light")).toBe(themeFor("light", "developer"));
    for (const hint of HINTS) {
      for (const identity of ["developer", "hacker"] as const) {
        const theme = themeFor(hint, identity);
        expect(theme).toBe(themeFor(hint, identity));
        expect(Object.isFrozen(theme)).toBe(true);
      }
      expect(themeFor(hint, "hacker")).not.toBe(themeFor(hint, "developer"));
    }
  });

  it.each(HINTS)("hacker %s ANSI fallbacks stay warm in 256-color and 16-color modes", (hint) => {
    const hacker = themeFor(hint, "hacker");
    const developer = themeFor(hint, "developer");
    for (const token of [...BRAND_TOKENS, ...ACCENT_TOKENS]) {
      const hex = colorHex(hacker[token]);
      const index = nearestAnsi256(hex);
      expect(index, `${hint} ${token} ansi256`).toBeGreaterThanOrEqual(16);
      expect(isWarm(ansi256Rgb(index)), `${hint} ${token} ansi256=${index}`).toBe(true);
      const name = nearestAnsi16(hex);
      expect(["red", "redBright"], `${hint} ${token} ansi16=${name}`).toContain(name);
      expect(isWarm(ANSI_SGR_RGB[SGR_BY_COLOR[name as "red" | "redBright"]]), `${hint} ${token}`).toBe(true);
    }
    const devAqua = colorHex(developer.aqua);
    const devName: AnsiColorName = nearestAnsi16(devAqua);
    expect(["cyan", "cyanBright"]).toContain(devName);
    expect(isWarm(ANSI_SGR_RGB[SGR_BY_COLOR[devName as "cyan" | "cyanBright"]]!)).toBe(false);
    expect(nearestAnsi256(devAqua)).not.toBe(nearestAnsi256(colorHex(hacker.aqua)));
  });

  it("locks the exact hacker ANSI fallback indices", () => {
    const dark = themeFor("dark", "hacker");
    const light = themeFor("light", "hacker");
    expect(nearestAnsi256(colorHex(dark.aqua))).toBe(173);
    expect(nearestAnsi256(colorHex(dark.aquaLight))).toBe(180);
    expect(nearestAnsi256(colorHex(dark.chipTeal))).toBe(131);
    expect(nearestAnsi256(colorHex(dark.toolOutput))).toBe(180);
    expect(nearestAnsi16(colorHex(dark.aqua))).toBe("redBright");
    expect(nearestAnsi16(colorHex(dark.chipTeal))).toBe("red");
    expect(nearestAnsi256(colorHex(dark.magenta))).toBe(173);
    expect(nearestAnsi256(colorHex(dark.spinner))).toBe(180);
    expect(nearestAnsi256(colorHex(dark.thinking))).toBe(141);
    expect(nearestAnsi256(colorHex(dark.thinkingDim))).toBe(104);
    expect(nearestAnsi256(colorHex(dark.current))).toBe(173);
    expect(nearestAnsi256(colorHex(dark.currentSelected))).toBe(224);
    expect(nearestAnsi256(colorHex(dark.chipIndigo))).toBe(131);
    expect(nearestAnsi256(colorHex(dark.askBorder))).toBe(180);
    expect(nearestAnsi16(colorHex(dark.chipIndigo))).toBe("red");
    expect(nearestAnsi256(colorHex(light.aqua))).toBe(173);
    expect(nearestAnsi256(colorHex(light.aquaLight))).toBe(210);
    expect(nearestAnsi256(colorHex(light.chipTeal))).toBe(131);
    expect(nearestAnsi256(colorHex(light.toolOutput))).toBe(173);
    expect(nearestAnsi256(colorHex(light.magenta))).toBe(173);
    expect(nearestAnsi256(colorHex(light.spinner))).toBe(131);
    expect(nearestAnsi256(colorHex(light.thinking))).toBe(99);
    expect(nearestAnsi256(colorHex(light.thinkingDim))).toBe(98);
    expect(nearestAnsi256(colorHex(light.current))).toBe(173);
    expect(nearestAnsi256(colorHex(light.currentSelected))).toBe(224);
    expect(nearestAnsi256(colorHex(light.chipIndigo))).toBe(131);
    expect(nearestAnsi256(colorHex(light.askBorder))).toBe(210);
    expect(nearestAnsi16(colorHex(light.aqua))).toBe("redBright");
    expect(nearestAnsi16(colorHex(light.aquaLight))).toBe("redBright");
  });

  it.each(["developer", "hacker"] as const)("paints %s intro accents with the shared orange palette", (identity) => {
    for (const hint of HINTS) {
      const theme = themeFor(hint, identity);
      const intro = introHeader(identity, hint);
      expect(intro).toContain(foregroundSequence(colorHex(theme.magenta)));
      expect(intro).toContain(backgroundSequence(colorHex(theme.chipTeal)));
    }
  });

  it.each(HINTS)("renders every branded surface in the hacker %s palette without developer Aqua codes", (hint) => {
    const hacker = themeFor(hint, "hacker");
    const developerCodes = new Set<string>();
    for (const devHint of HINTS) {
      const developer = themeFor(devHint, "developer");
      for (const token of BRAND_TOKENS) developerCodes.add(rgbCodes(colorHex(developer[token])));
    }
    for (const hex of WORDMARK_RAMPS.developer) developerCodes.add(rgbCodes(hex));

    const surfaces: ReadonlyArray<readonly [string, string, string]> = [
      ["intro header", introHeader("hacker", hint), foregroundSequence(colorHex(hacker.inputBorder))],
      ["exit summary", exitSummary("hacker", hint), foregroundSequence(colorHex(hacker.aqua))],
      ["wordmark", renderWordmark("clai", { indent: "", identity: "hacker" }), foregroundSequence(WORDMARK_RAMPS.hacker.at(-1)!)],
      ["composer border", composerBorder("hacker", hint), foregroundSequence(colorHex(hacker.inputBorder))],
      ["scope panel", scopePanel("hacker", hint), foregroundSequence(colorHex(hacker.inputBorder))],
    ];

    for (const [label, output, expectedSequence] of surfaces) {
      expect(output, `${label} (${hint}) contains hacker palette`).toContain(expectedSequence);
      for (const code of developerCodes) {
        expect(output, `${label} (${hint}) leaks developer fg ${code}`).not.toContain(`\x1b[38;2;${code}m`);
        expect(output, `${label} (${hint}) leaks developer bg ${code}`).not.toContain(`\x1b[48;2;${code}m`);
      }
    }
  });

  it("keeps developer renders on the Aqua palette", () => {
    const developer = themeFor("dark", "developer");
    expect(introHeader("developer", "dark")).toContain(foregroundSequence(colorHex(developer.inputBorder)));
    expect(exitSummary("developer", "dark")).toContain(foregroundSequence(colorHex(developer.aqua)));
    expect(composerBorder("developer", "dark")).toContain(foregroundSequence(colorHex(developer.inputBorder)));
    expect(scopePanel("developer", "dark")).toContain(foregroundSequence(colorHex(developer.inputBorder)));
  });

  it("repaints cached transcript blocks when the identity switches", () => {
    const turn = scriptedTurn();
    const cache = new FeedBlockCache();
    const developerView = feedView(turn, { columns: 80 });
    const developerBlocks = buildFeedBlocks(turn.state, developerView, cache);
    const hackerInk = createInkTheme({
      themeHint: "dark",
      colorMode: "truecolor",
      unicode: true,
      identity: "hacker",
    });
    const hackerView = { ...developerView, ink: hackerInk };
    const switched = buildFeedBlocks(turn.state, hackerView, cache);
    const fresh = buildFeedBlocks(turn.state, hackerView);

    const closedDeveloper = developerBlocks.filter((block) => !block.open);
    expect(closedDeveloper.length).toBeGreaterThan(0);
    for (const block of closedDeveloper) {
      const repainted = switched.find((candidate) => candidate.itemId === block.itemId);
      const expected = fresh.find((candidate) => candidate.itemId === block.itemId);
      expect(repainted, block.itemId).toBeDefined();
      expect(repainted, block.itemId).not.toBe(block);
      expect(repainted!.lines).toEqual(expected!.lines);
    }

    const repeated = buildFeedBlocks(turn.state, hackerView, cache);
    for (const block of switched.filter((candidate) => !candidate.open)) {
      expect(repeated.find((candidate) => candidate.itemId === block.itemId)).toBe(block);
    }

    cache.clear();
    const cleared = buildFeedBlocks(turn.state, hackerView, cache);
    for (const block of switched.filter((candidate) => !candidate.open)) {
      expect(cleared.find((candidate) => candidate.itemId === block.itemId)).not.toBe(block);
    }
  });

  it("keeps the intro card repainted when the identity switches", () => {
    const turn = scriptedTurn();
    const cache = new FeedBlockCache();
    const developerView = feedView(turn, { columns: 100, withIntro: true });
    const developerIntro = buildFeedBlocks(turn.state, developerView, cache).find((block) => block.kind === "intro");
    expect(developerIntro).toBeDefined();
    expect(developerIntro!.lines.join("\n")).toContain(foregroundSequence(DEVELOPER_BRAND.dark.inputBorder));

    const hackerInk = createInkTheme({
      themeHint: "dark",
      colorMode: "truecolor",
      unicode: true,
      identity: "hacker",
    });
    const hackerIntro = buildFeedBlocks(turn.state, { ...developerView, ink: hackerInk }, cache).find(
      (block) => block.kind === "intro",
    );
    expect(hackerIntro).toBeDefined();
    const painted = hackerIntro!.lines.join("\n");
    expect(painted).toContain(foregroundSequence(HACKER_BRAND.dark.inputBorder));
    expect(painted).not.toContain(foregroundSequence(DEVELOPER_BRAND.dark.inputBorder));
    expect(painted).not.toContain(backgroundSequence(DEVELOPER_BRAND.dark.chipTeal));
  });
});

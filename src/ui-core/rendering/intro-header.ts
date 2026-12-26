import { ultraGlow } from "./picker-accents.js";
import chalk from "chalk";
import { homedir } from "node:os";
import { sep } from "node:path";
import { normalizeProvider } from "../../llm/provider.js";
import { getProvider } from "../../llm/router.js";
import { renderWordmark, wordmarkWidth } from "./wordmark.js";
import { DEFAULT_PERMISSION_MODE, permissionModeLabel } from "../../safety/permission-mode.js";
import { CARD_INSET_COLUMNS } from "./card-style.js";
import { identityMeta, type Identity } from "../../identity.js";
import { middleClipText, terminalWidth } from "./text-width.js";
import { colorHex, modeBadgeToken, themeFor, type Theme } from "./theme.js";

const SGR = /\x1b\[[0-9;]*m/g;

const CHIP_BG = "#3F3F46";
const CHIP_TEXT = "#FFFFFF";

const PERMISSION_BG: Record<string, string> = {
  default: "#166534",
  "allow-all": "#1D4ED8",
  "full-access": "#9F1239",
};

export interface IntroHeaderOptions {
  width: number;
  version: string;
  mode: string;
  provider: string;
  model: string;
  permissions: string;
  workdir: string;
  variant?: string | undefined;
  ultra?: boolean | undefined;
  paintBorder?: ((text: string) => string) | undefined;
  theme?: Theme | undefined;
  identity?: Identity | undefined;
}

export function displayWorkdir(workdir: string, home: string = homedir()): string {
  if (!home) return workdir;
  if (workdir === home) return "~";
  const next = workdir.charAt(home.length);
  return workdir.startsWith(home) && (next === "/" || next === sep) ? `~${workdir.slice(home.length)}` : workdir;
}

function visibleWidth(text: string): number {
  return terminalWidth(text.replace(SGR, ""));
}

function fitCell(content: string, width: number, align: "left" | "center" = "left"): string {
  const len = visibleWidth(content);
  if (len > width) return middleClipText(content.replace(SGR, ""), width);
  const total = width - len;
  if (align === "left") return content + " ".repeat(total);
  const left = Math.floor(total / 2);
  return " ".repeat(left) + content + " ".repeat(total - left);
}

const ULTRA_MARK = "✦ ultra · ";

function paintUltra(theme: Theme): (text: string) => string {
  return (text) => {
    const split = text.startsWith(ULTRA_MARK) ? ULTRA_MARK.length : Math.min(text.length, ULTRA_MARK.length);
    const glow = ultraGlow(text.slice(0, split).replace(/ · $/, ""), theme).map((segment) => chalk.hex(segment.fg).bold(segment.text)).join("");
    const separator = text.slice(0, split).endsWith(" · ") ? chalk.hex(theme.muted)(" · ") : "";
    return `${glow}${separator}${chalk.hex(theme.activity).bold(text.slice(split))}`;
  };
}

function effortOf(variant: string | undefined): string | undefined {
  return variant && variant !== "off" ? variant : undefined;
}

export function renderIntroHeaderLines(opts: IntroHeaderOptions): string[] {
  const prevLevel = chalk.level;
  if (chalk.level < 3) chalk.level = 3;

  try {
    return renderIntroHeaderLinesInner(opts);
  } finally {
    chalk.level = prevLevel;
  }
}

interface CardModel {
  readonly version: string;
  readonly mode: string;
  readonly provider: string;
  readonly model: string;
  readonly rawPermissions: string;
  readonly permissions: string;
  readonly effort: string | undefined;
  readonly ultra: boolean;
  readonly cwd: string;
  readonly theme: Theme;
  readonly identity: Identity;
  readonly paintBorder: (text: string) => string;
}

function resolveCard(opts: IntroHeaderOptions): CardModel {
  const providerId = normalizeProvider(opts.provider || "openai");
  const rawPermissions = opts.permissions || DEFAULT_PERMISSION_MODE;
  const identity = opts.identity ?? "developer";
  const theme = opts.theme ?? themeFor("dark", identity);
  return {
    version: opts.version || "0.0.0",
    mode: (opts.mode || "agent").toLowerCase(),
    provider: providerId ? getProvider(providerId).displayName : opts.provider || "openai",
    model: opts.model || "gpt-4",
    rawPermissions,
    permissions: permissionModeLabel(rawPermissions),
    effort: opts.ultra ? `${ULTRA_MARK}${effortOf(opts.variant) ?? "highest available"}` : effortOf(opts.variant),
    ultra: opts.ultra === true,
    cwd: opts.workdir,
    theme,
    identity,
    paintBorder: opts.paintBorder ?? ((text: string) => chalk.hex(colorHex(theme.inputBorder))(text)),
  };
}

function modeBadge(card: CardModel): string {
  const bg = card.theme[modeBadgeToken(card.mode)];
  return chalk.bgHex(colorHex(bg)).hex(CHIP_TEXT).bold(` ${card.mode.toUpperCase()} MODE `);
}

function permissionBadge(card: CardModel, withLabel: boolean): string {
  const bg = PERMISSION_BG[card.rawPermissions] ?? CHIP_BG;
  const value = chalk.bgHex(bg).hex(CHIP_TEXT).bold(` ${card.permissions.toUpperCase()} `);
  return withLabel ? chalk.bgHex(CHIP_BG).hex(CHIP_TEXT)(" PERMS ") + value : value;
}

function identityBadge(card: CardModel): string {
  if (card.identity !== "hacker") return "";
  return chalk.bgHex(colorHex(card.theme.chipTeal)).hex(CHIP_TEXT).bold(" HACKER ");
}

function badgeRows(card: CardModel, width: number): string[] {
  const mode = modeBadge(card);
  const identity = identityBadge(card);
  const labelled = permissionBadge(card, true);
  const compact = permissionBadge(card, false);
  const inline = [mode, identity, labelled].filter(Boolean).join("  ");
  if (visibleWidth(inline) <= width) return [inline];
  const perm = visibleWidth(labelled) <= width ? labelled : compact;
  if (identity) {
    const pair = `${mode}  ${identity}`;
    return visibleWidth(pair) <= width ? [pair, perm] : [mode, identity, perm];
  }
  return [mode, perm];
}

function infoRows(card: CardModel, width: number): string[] {
  const t = card.theme;
  const rows: [string, string, string, (s: string) => string][] = [
    ["workdir", "dir", card.cwd, chalk.hex(t.foreground)],
    ["model", "model", card.model, chalk.hex(t.cyan)],
    ["provider", "prov", card.provider, chalk.hex(t.success)],
  ];
  if (card.effort) rows.push(["effort", "eff", card.effort, card.ultra ? paintUltra(t) : chalk.hex(t.magenta)]);
  rows.push(["version", "ver", card.version, chalk.hex(t.foreground)]);

  const useShort = width < 30;
  const labelWidth = Math.max(...rows.map(([full, short]) => (useShort ? short : full).length));
  return rows.map(([full, short, value, ink]) => {
    const label = (useShort ? short : full).padEnd(labelWidth);
    const chip = chalk.bgHex(CHIP_BG).hex(CHIP_TEXT).bold(` ${label} `);
    const room = Math.max(2, width - labelWidth - 3);
    return `${chip} ${ink(middleClipText(value, room))}`;
  });
}

function hintText(card: CardModel, entries: readonly [string, string][]): string {
  return entries
    .map(([key, label]) => chalk.hex(card.theme.cyan)(key) + (label ? chalk.hex(card.theme.muted)(` ${label}`) : ""))
    .join(chalk.hex(card.theme.hint)(" · "));
}

function welcomeLine(card: CardModel, budget: number): string {
  const greetings = [`Welcome to clai v${card.version}!`, `clai v${card.version}`];
  const candidates: [string, string][][] = [
    [["/help", "commands"], ["/history", "past chats"], ["shift+tab", "switch mode"]],
    [["/help", "commands"], ["/history", "past chats"]],
    [["/help", ""], ["/history", ""]],
    [["/help", ""]],
    [],
  ];
  for (const greeting of greetings) {
    for (const entries of candidates) {
      const hints = hintText(card, entries);
      const total = greeting.length + (entries.length > 0 ? 2 + visibleWidth(hints) : 0);
      if (total <= budget) {
        return chalk.hex(card.theme.success).bold(greeting) + (entries.length > 0 ? `  ${hints}` : "");
      }
    }
  }
  return chalk.hex(card.theme.success).bold(middleClipText(greetings[1]!, Math.max(1, budget)));
}

function renderIntroHeaderLinesInner(opts: IntroHeaderOptions): string[] {
  const card = resolveCard(opts);
  const { paintBorder } = card;
  const lead = " ".repeat(CARD_INSET_COLUMNS);

  const totalWidth = Math.max(24, opts.width);
  const OVERHEAD = 7;
  const available = Math.max(12, totalWidth - CARD_INSET_COLUMNS * 2 - OVERHEAD);

  const minSideBySide = Math.max(wordmarkWidth("clai") * 2, 36);
  if (available < minSideBySide) return renderCompactCard(card, totalWidth);

  const leftWidth = Math.floor(available / 2);
  const rightWidth = available - leftWidth;

  const wmLines = renderWordmark("clai", {
    indent: "",
    size: leftWidth >= wordmarkWidth("clai", "large") ? "large" : "compact",
    identity: card.identity,
  }).split("\n");

  const rightRows = ["", ...infoRows(card, rightWidth), "", ...badgeRows(card, rightWidth), ""];
  const rowCount = Math.max(wmLines.length + 2, rightRows.length);

  const top = lead + paintBorder(`╭${"─".repeat(leftWidth + 2)}┬${"─".repeat(rightWidth + 2)}╮`);
  const bottom = lead + paintBorder(`╰${"─".repeat(leftWidth + 2)}┴${"─".repeat(rightWidth + 2)}╯`);

  const wmPadTop = Math.floor((rowCount - wmLines.length) / 2);
  const paddedWm = [...Array<string>(wmPadTop).fill(""), ...wmLines];
  const rightPadTop = Math.floor((rowCount - rightRows.length) / 2);
  const paddedRight = [...Array<string>(rightPadTop).fill(""), ...rightRows];

  const middle: string[] = [];
  for (let i = 0; i < rowCount; i++) {
    const leftCell = fitCell(paddedWm[i] ?? "", leftWidth, "center");
    const rightCell = fitCell(paddedRight[i] ?? "", rightWidth);
    middle.push(
      lead + paintBorder("│") + ` ${leftCell} ` + paintBorder("│") + ` ${rightCell} ` + paintBorder("│"),
    );
  }

  const boxOuterWidth = CARD_INSET_COLUMNS * 2 + leftWidth + rightWidth + OVERHEAD;
  const centered = (text: string): string =>
    " ".repeat(Math.max(0, Math.floor((boxOuterWidth - visibleWidth(text)) / 2))) + text;

  const meta = identityMeta(card.identity);
  const tagline = available >= 64 ? meta.taglineWide : meta.taglineNarrow;

  return [
    "",
    top,
    ...middle,
    bottom,
    "",
    centered(chalk.hex(card.theme.foreground)(middleClipText(tagline, boxOuterWidth))),
    centered(welcomeLine(card, boxOuterWidth)),
  ];
}

function renderCompactCard(card: CardModel, totalWidth: number): string[] {
  const { paintBorder } = card;
  const lead = " ".repeat(CARD_INSET_COLUMNS);
  const rule = Math.max(8, totalWidth - CARD_INSET_COLUMNS * 2 - 2);
  const inner = Math.max(6, rule - 2);
  const row = (content: string, align: "left" | "center" = "left"): string =>
    lead + paintBorder("│") + ` ${fitCell(content, inner, align)} ` + paintBorder("│");

  const wmLines =
    inner >= wordmarkWidth("clai")
      ? renderWordmark("clai", { indent: "", identity: card.identity }).split("\n")
      : [chalk.hex(colorHex(card.theme.inputBorder)).bold("clai")];
  const lines: string[] = ["", lead + paintBorder(`╭${"─".repeat(rule)}╮`)];
  for (const wm of wmLines) lines.push(row(wm, "center"));
  lines.push(row(""));
  for (const info of infoRows(card, inner)) lines.push(row(info));
  lines.push(row(""));
  for (const badge of badgeRows(card, inner)) lines.push(row(badge));
  lines.push(lead + paintBorder(`╰${"─".repeat(rule)}╯`));
  lines.push("");
  lines.push(lead + welcomeLine(card, Math.max(1, totalWidth - CARD_INSET_COLUMNS)));
  return lines;
}

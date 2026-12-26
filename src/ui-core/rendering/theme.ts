import type { Mode } from "../../types.js";
import type { ThemeHint } from "../bootstrap/capabilities.js";
import { DEFAULT_IDENTITY, type Identity } from "../../identity.js";

export interface TerminalColor {
  readonly hex: string;
  readonly role: "background";
}

export type ThemeColor = string | TerminalColor;

export const colorHex = (color: ThemeColor): string => typeof color === "string" ? color : color.hex;

const terminalBackground = (hex: string): TerminalColor => Object.freeze({ hex, role: "background" });

export const ORANGE_PALETTE = Object.freeze({
  orange: "#D77757",
  orangeMid: "#E2886C",
  orangeLight: "#EB9F7F",
  orangePale: "#F59575",
  orangeDeep: "#B85532",
  orangeDark: "#8F3F22",
  orangeCream: "#FFE7DD",
} as const);

export interface Theme {
  readonly background: TerminalColor;
  readonly foreground: string;
  readonly strongForeground: string;
  readonly muted: string;
  readonly accent: string;
  readonly border: string;
  readonly statusBackground: string;
  readonly selection: string;
  readonly rowA: string;
  readonly rowB: string;
  readonly chip: string;
  readonly mode: string;
  readonly success: string;
  readonly successBg: string;
  readonly failedBg: string;
  readonly magenta: string;
  readonly cyan: string;
  readonly markdownHighlight: string;
  readonly aqua: string;
  readonly aquaLight: string;
  readonly white: string;
  readonly response: string;
  readonly activity: string;
  readonly activityBg: string;
  readonly spinner: string;
  readonly queued: string;
  readonly chipTeal: string;
  readonly toastBg: string;
  readonly chipIndigo: string;
  readonly prompt: string;
  readonly thinking: string;
  /** The "current" marker in pickers: the "type to filter" magenta. */
  readonly current: string;
  /** The same marker on the teal selected row, lifted so it stays crisp there. */
  readonly currentSelected: string;
  readonly thinkingDim: string;
  readonly thinkingBg: string;
  readonly inputBorder: string;
  readonly askBorder: string;
  readonly planBorder: string;
  readonly userBorder: string;
  readonly toolBorder: string;
  readonly toolOutput: string;
  readonly toolText: string;
  readonly hint: string;
  readonly userBg: string;
  readonly modalBorder: string;
  readonly secretAccent: string;
  readonly secretActive: string;
  readonly diffAdd: string;
  readonly diffDel: string;
  readonly diffGutter: string;
  readonly diffAddBg: string;
  readonly diffDelBg: string;
  readonly synKeyword: string;
  readonly synString: string;
  readonly synComment: string;
  readonly synNumber: string;
  readonly synFunction: string;
  readonly synType: string;
  readonly synProperty: string;
  readonly synOperator: string;
  readonly synRegex: string;
  readonly searchMatch: string;
  readonly searchMatchText: string;
  readonly searchActive: string;
  readonly searchActiveText: string;
}

const DARK_DEV_THEME: Theme = Object.freeze({
  background: terminalBackground("#000000"),
  foreground: "#F4F4F5",
  strongForeground: "#FFFFFF",
  muted: "#A1A1AA",
  accent: "#5cc8ff",
  border: "#22D3EE",
  statusBackground: "#141417",
  selection: "#2563EB",
  rowA: "#1F1F23",
  rowB: "#111113",
  chip: "#3F3F46",
  mode: "#B45309",
  success: "#5FD75F",
  successBg: "#166534",
  failedBg: "#991B1B",
  magenta: ORANGE_PALETTE.orange,
  cyan: "#67E8F9",
  markdownHighlight: "#11A8CD",
  aqua: "#2EEBFF",
  aquaLight: "#67E8F9",
  white: "#FFFFFF",
  response: "#5FD75F",
  activity: "#FACC15",
  activityBg: "#854D0E",
  spinner: ORANGE_PALETTE.orangeLight,
  queued: "#854D0E",
  chipTeal: "#0E7490",
  toastBg: "#155E75",
  chipIndigo: ORANGE_PALETTE.orangeDeep,
  prompt: "#B45309",
  thinking: "#A78BFA",
  current: ORANGE_PALETTE.orange,
  currentSelected: ORANGE_PALETTE.orangeCream,
  thinkingDim: "#8B79C4",
  thinkingBg: "#140F1C",
  inputBorder: "#2EEBFF",
  askBorder: ORANGE_PALETTE.orangeLight,
  planBorder: "#F59E0B",
  userBorder: "#f5b351",
  toolBorder: "#3B82F6",
  toolOutput: "#7DD3FC",
  toolText: "#BABAC2",
  hint: "#71717A",
  userBg: "#1C1C20",
  modalBorder: "#22D3EE",
  secretAccent: "#e0b000",
  secretActive: "#f5c542",
  diffAdd: "#5FD75F",
  diffDel: "#F87171",
  diffGutter: "#6B6B74",
  diffAddBg: "#163A16",
  diffDelBg: "#4A221D",
  synKeyword: "#569CD6",
  synString: "#CE9178",
  synComment: "#6A9955",
  synNumber: "#B5CEA8",
  synFunction: "#DCDCAA",
  synType: "#4EC9B0",
  synProperty: "#9CDCFE",
  synOperator: "#D4D4D4",
  synRegex: "#D16969",
  searchMatch: "#6B4F12",
  searchMatchText: "#FEF3C7",
  searchActive: "#FACC15",
  searchActiveText: "#000000",
});

const LIGHT_DEV_THEME: Theme = Object.freeze({
  background: terminalBackground("#fdfdfd"),
  foreground: "#1c1f24",
  strongForeground: "#1c1f24",
  muted: "#6b7280",
  accent: "#0969da",
  border: "#0891B2",
  statusBackground: "#f0f2f4",
  selection: "#0969da",
  rowA: "#eef2f7",
  rowB: "#f8fafc",
  chip: "#e2e8f0",
  mode: "#B45309",
  success: "#16A34A",
  successBg: "#14532d",
  failedBg: "#7f1d1d",
  magenta: ORANGE_PALETTE.orange,
  cyan: "#0891b2",
  markdownHighlight: "#11A8CD",
  aqua: "#0891B2",
  aquaLight: "#22D3EE",
  white: "#FFFFFF",
  response: "#15803d",
  activity: "#a16207",
  activityBg: "#92400E",
  spinner: ORANGE_PALETTE.orangeDeep,
  queued: "#854D0E",
  chipTeal: "#0e7490",
  toastBg: "#155E75",
  chipIndigo: ORANGE_PALETTE.orangeDeep,
  prompt: "#b45309",
  thinking: "#7c3aed",
  current: ORANGE_PALETTE.orange,
  currentSelected: ORANGE_PALETTE.orangeCream,
  thinkingDim: "#9a72e0",
  thinkingBg: "#F5F0FF",
  inputBorder: "#06B6D4",
  askBorder: ORANGE_PALETTE.orangePale,
  planBorder: "#B45309",
  userBorder: "#f5b351",
  toolBorder: "#2563eb",
  toolOutput: "#0369a1",
  toolText: "#3B4452",
  hint: "#8A94A3",
  userBg: "#EDF1F6",
  modalBorder: "#0891B2",
  secretAccent: "#e0b000",
  secretActive: "#f5c542",
  diffAdd: "#15803d",
  diffDel: "#dc2626",
  diffGutter: "#94a3b8",
  diffAddBg: "#dafbe1",
  diffDelBg: "#ffebe9",
  synKeyword: "#0000ff",
  synString: "#a31515",
  synComment: "#008000",
  synNumber: "#098658",
  synFunction: "#795e26",
  synType: "#267f99",
  synProperty: "#001080",
  synOperator: "#000000",
  synRegex: "#811f3f",
  searchMatch: "#FDE68A",
  searchMatchText: "#1C1F24",
  searchActive: "#F59E0B",
  searchActiveText: "#000000",
});

const HACKER_DARK_OVERRIDES = {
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
} as const satisfies Partial<Theme>;

const HACKER_LIGHT_OVERRIDES = {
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
} as const satisfies Partial<Theme>;

const DARK_HACKER_THEME: Theme = Object.freeze({ ...DARK_DEV_THEME, ...HACKER_DARK_OVERRIDES });
const LIGHT_HACKER_THEME: Theme = Object.freeze({ ...LIGHT_DEV_THEME, ...HACKER_LIGHT_OVERRIDES });

export function themeFor(hint: ThemeHint, identity: Identity = DEFAULT_IDENTITY): Theme {
  if (identity === "hacker") return hint === "light" ? LIGHT_HACKER_THEME : DARK_HACKER_THEME;
  return hint === "light" ? LIGHT_DEV_THEME : DARK_DEV_THEME;
}

export function brandHex(hint: ThemeHint, identity: Identity = DEFAULT_IDENTITY): string {
  return colorHex(themeFor(hint, identity).aqua);
}

export type ThemeColorToken = keyof Theme;

const MODE_BADGE_TOKENS: Readonly<Record<Mode, ThemeColorToken>> = {
  agent: "chipTeal",
  ask: "chipIndigo",
  plan: "mode",
};

const MODE_COMPOSER_BORDER_TOKENS: Readonly<Record<Mode, ThemeColorToken>> = {
  agent: "inputBorder",
  ask: "askBorder",
  plan: "planBorder",
};

export function modeBadgeToken(mode: string): ThemeColorToken {
  return Object.hasOwn(MODE_BADGE_TOKENS, mode)
    ? MODE_BADGE_TOKENS[mode as Mode]
    : MODE_BADGE_TOKENS.agent;
}

export function composerBorderToken(mode: string): ThemeColorToken {
  return Object.hasOwn(MODE_COMPOSER_BORDER_TOKENS, mode)
    ? MODE_COMPOSER_BORDER_TOKENS[mode as Mode]
    : MODE_COMPOSER_BORDER_TOKENS.agent;
}

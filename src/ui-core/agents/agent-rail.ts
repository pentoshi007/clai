import type { AgentTab } from "./agent-views.js";
import type { RailGraphics } from "./rail-graphics.js";

const MIN_COLUMNS = 40;
const CELLS = 3;
const MIN_LIST_ROWS = 5;

export const AGENT_RAIL_WIDTH = CELLS + 2;

export interface AgentRailRow {
  readonly tab?: AgentTab | undefined;
  readonly scrollTo?: number | undefined;
  readonly left: string;
  readonly label: string;
  readonly close: string;
  readonly right: string;
  readonly color?: string | undefined;
}

export interface AgentRail {
  readonly rows: readonly AgentRailRow[];
  readonly start: number;
  readonly lastStart: number;
}

export interface AgentRailInput {
  readonly tabs: readonly AgentTab[];
  readonly height: number;
  readonly unicode: boolean;
  readonly start?: number | undefined;
  readonly graphics?: RailGraphics | undefined;
}

export type AgentRailAction =
  | { readonly kind: "activate" | "close"; readonly id: string; readonly start: number | undefined }
  | { readonly kind: "scroll"; readonly start: number };

interface RailFrame {
  readonly side: string;
  readonly rule: string;
  readonly middle: readonly [string, string];
  readonly bottom: readonly [string, string];
  readonly close: string;
  readonly button: string;
  readonly up: string;
  readonly down: string;
}

const UNICODE_FRAME: RailFrame = { side: "│", rule: "─", middle: ["├", "┤"], bottom: ["├", "┘"], button: "✖", close: "✖", up: "▲", down: "▼" };
const ASCII_FRAME: RailFrame = { side: "|", rule: "-", middle: ["+", "+"], bottom: ["+", "+"], button: "X", close: "x", up: "^", down: "v" };

export function agentRailWidth(tabs: readonly AgentTab[], columns: number): number {
  return tabs.length > 1 && columns >= MIN_COLUMNS ? AGENT_RAIL_WIDTH : 0;
}

const clamp = (value: number, maximum: number): number => Math.max(0, Math.min(value, maximum));

const centered = (text: string): string => text.padStart(Math.ceil((CELLS + text.length) / 2)).padEnd(CELLS);

const stacked = (label: string): readonly string[] => label.match(/\d+|[a-z]/gi) ?? [label];

interface BoxStyle {
  readonly numbered: boolean;
  readonly padded: boolean;
}

const BOX_STYLES: readonly BoxStyle[] = [
  { numbered: false, padded: true },
  { numbered: false, padded: false },
  { numbered: true, padded: false },
];

function railParts(frame: RailFrame, graphics: RailGraphics | undefined) {
  const edges = { left: frame.side, right: frame.side };
  const rule = ([left, right]: readonly [string, string]): AgentRailRow =>
    ({ left, label: frame.rule.repeat(CELLS), close: "", right });
  const letters = (tab: AgentTab, parts: readonly string[]): readonly AgentRailRow[] =>
    parts.map((part) => ({ ...edges, tab, label: centered(part), close: "" }));
  const name = (tab: AgentTab, padded: boolean): readonly AgentRailRow[] => {
    if (!graphics) return letters(tab, padded ? ["", ...stacked(tab.label), ""] : stacked(tab.label));
    const { color, cells } = graphics.label(tab);
    return cells.map((label) => ({ ...edges, tab, label, close: "", color }));
  };
  const closeButton = (tab: AgentTab): readonly AgentRailRow[] => {
    if (!tab.closable) return [];
    if (!graphics) return [{ ...edges, tab, label: "", close: centered(frame.button) }];
    const { color, cells } = graphics.close(tab);
    return cells.map((close) => ({ ...edges, tab, label: "", close, color }));
  };
  const fitted = (row: Omit<AgentRailRow, "left" | "right">): AgentRailRow =>
    ({ ...row, left: frame.side, right: row.label.length + row.close.length > CELLS ? "" : frame.side });
  const listed = (tab: AgentTab): AgentRailRow =>
    fitted({ tab, label: tab.shortLabel.padStart(CELLS - 1), close: frame.close });
  const arrow = (symbol: string, hidden: number, scrollTo: number): AgentRailRow =>
    fitted({ label: hidden ? symbol + String(hidden).padStart(CELLS - 1) : " ".repeat(CELLS), close: "", ...(hidden ? { scrollTo } : {}) });
  return { rule, letters, name, closeButton, listed, arrow };
}

function boxedRows({ tabs, graphics }: AgentRailInput, { numbered, padded }: BoxStyle, frame: RailFrame): readonly AgentRailRow[] {
  const { rule, letters, name, closeButton } = railParts(frame, graphics);
  return tabs.flatMap((tab, index) => [
    ...(numbered && tab.closable ? letters(tab, [tab.shortLabel]) : name(tab, padded)),
    ...closeButton(tab),
    rule(index === tabs.length - 1 ? frame.bottom : frame.middle),
  ]);
}

function listRail({ tabs, height, graphics, start: requested }: AgentRailInput, frame: RailFrame): AgentRail {
  const [main, ...agents] = tabs;
  if (!main) return { rows: [], start: 0, lastStart: 0 };
  const { rule, letters, name, listed, arrow } = railParts(frame, graphics);
  const box = [...name(main, false), rule(frame.middle)];
  const head = height - box.length >= MIN_LIST_ROWS ? box : letters(main, [main.shortLabel]);
  const room = height - head.length;
  if (agents.length <= room) return { rows: [...head, ...agents.map(listed), rule(frame.bottom)], start: 0, lastStart: 0 };
  const visible = Math.max(1, room - 2);
  const lastStart = agents.length - visible;
  const start = clamp(requested ?? agents.findIndex((tab) => tab.active) - Math.floor(visible / 2), lastStart);
  return {
    start, lastStart,
    rows: [
      ...head,
      arrow(frame.up, start, clamp(start - visible, lastStart)),
      ...agents.slice(start, start + visible).map(listed),
      arrow(frame.down, lastStart - start, clamp(start + visible, lastStart)),
    ],
  };
}

export function layoutAgentRail(input: AgentRailInput): AgentRail {
  const { height } = input;
  const frame = input.unicode ? UNICODE_FRAME : ASCII_FRAME;
  const boxed = BOX_STYLES.map((style) => boxedRows(input, style, frame)).find((rows) => rows.length <= height + 1);
  const rail = boxed ? { rows: boxed, start: 0, lastStart: 0 } : listRail(input, frame);
  const blank: AgentRailRow = { left: frame.side, label: " ".repeat(CELLS), close: "", right: " " };
  const filler = Array.from({ length: Math.max(0, height - rail.rows.length) }, () => blank);
  return { ...rail, rows: [...rail.rows.slice(0, height), ...filler] };
}

export function agentRailAction({ rows, start, lastStart }: AgentRail, row: number, column: number): AgentRailAction | undefined {
  const target = rows[row];
  if (!target || column < 0 || column >= AGENT_RAIL_WIDTH) return undefined;
  if (target.scrollTo !== undefined) return { kind: "scroll", start: target.scrollTo };
  if (!target.tab) return undefined;
  const closes = target.close !== "" && (!target.label || column >= target.left.length + target.label.length);
  return { kind: closes ? "close" : "activate", id: target.tab.id, start: lastStart ? start : undefined };
}

export function agentRailWheel({ start, lastStart }: AgentRail, direction: "up" | "down"): AgentRailAction | undefined {
  return lastStart ? { kind: "scroll", start: clamp(start + (direction === "up" ? -1 : 1), lastStart) } : undefined;
}

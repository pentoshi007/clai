import { AGENT_INFO_LABEL_WIDTH, agentInfoRows, agentInfoTitle } from "../../ui-core/agents/agent-info.js";
import type { AgentRailRow } from "../../ui-core/agents/agent-rail.js";
import { AGENT_TONE_TOKEN, subagentTone } from "../../ui-core/agents/agent-tone.js";
import type { SubagentRun } from "../../agent/subagents/types.js";
import { clipToWidth } from "../render/ansi-text.js";
import type { InkTheme } from "../render/ink-theme.js";

export function agentRailLines(ink: InkTheme, rows: readonly AgentRailRow[]): readonly string[] {
  return rows.map(({ tab, scrollTo, left, label, close, right, color }) => {
    const frame = (text: string): string => ink.fg("hint", text);
    if (color) return frame(left) + ink.hex(color, label + close) + frame(right);
    if (!tab) return frame(left) + ink.fg(scrollTo === undefined ? "hint" : "cyan", label) + frame(right);
    const fg = AGENT_TONE_TOKEN[tab.tone];
    const raised = { bg: "chip", bold: true } as const;
    const name = label && (tab.active ? ink.style(label, { fg, ...raised }) : ink.fg(fg, label));
    const button = close && (label && !tab.active ? ink.fg("muted", close) : ink.style(close, { fg: label ? "muted" : fg, ...raised }));
    return frame(left) + name + button + frame(right);
  });
}

export interface AgentInfoInput {
  readonly ink: InkTheme;
  readonly run: SubagentRun;
  readonly expanded: boolean;
  readonly columns: number;
  readonly now: number;
}

export function agentInfoLines({ ink, run, expanded, columns, now }: AgentInfoInput): readonly string[] {
  const width = Math.max(1, Math.floor(columns));
  const clip = (line: string): string => clipToWidth(line, width, ink.glyphs.ellipsis);
  const [collapsedMark, expandedMark] = ink.unicode ? ["▸", "▾"] : [">", "v"];
  const title = clip(ink.style(`${expanded ? expandedMark : collapsedMark} ${agentInfoTitle(run)}`, { fg: AGENT_TONE_TOKEN[subagentTone(run)], bold: true }));
  if (!expanded) return [title];
  return [title, ...agentInfoRows(run, now).map(({ label, value }) =>
    clip(`  ${ink.fg("cyan", label.padEnd(AGENT_INFO_LABEL_WIDTH))}${ink.fg("muted", value)}`))];
}

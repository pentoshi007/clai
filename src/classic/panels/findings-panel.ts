import type { FindingsPane } from "../../ui-core/controllers/findings-controller.js";
import { wrapPlanText } from "../../ui-core/rendering/plan-view.js";
import { panelBodyHeight, panelBodyWidth, type PanelFrameInput } from "./panel-frame.js";
import type { PlanPanelState, PlanViewInput } from "./plan-panel.js";
import { handled, unhandled, type PanelKeyResult } from "./panel-effect.js";

interface Row {
  readonly index: number;
  readonly text: string;
  readonly detail: boolean;
}

function expandedIds(pane: FindingsPane, state: PlanPanelState): ReadonlySet<string> {
  return state.sessionId === pane.sessionId && state.expanded ? state.expanded : new Set();
}

export function findingRows(pane: FindingsPane, state: PlanPanelState, columns: number): Row[] {
  const expanded = expandedIds(pane, state);
  const width = Math.max(1, panelBodyWidth(columns) - 2);
  const rows: Row[] = [];
  pane.tasks.forEach((task, index) => {
    const open = expanded.has(task.id);
    const symbol = open ? "-" : "+";
    wrapPlanText(task.title, width).forEach((line, i) => {
      rows.push({ index, text: `${i ? " " : symbol} ${line}`, detail: false });
    });
    if (!open) return;
    for (const line of wrapPlanText(task.note ?? "", width)) rows.push({ index, text: `  ${line}`, detail: true });
  });
  return rows;
}

export function visibleFindings(pane: FindingsPane, state: PlanPanelState, columns: number, height: number): Row[] {
  const rows = findingRows(pane, state, columns);
  const start = Math.max(0, rows.findIndex(row => row.index === state.cursor));
  const next = rows.findIndex(row => row.index > state.cursor);
  const end = next < 0 ? rows.length : next;
  const scroll = Math.min(state.top, Math.max(0, end - start - height));
  const top = Math.max(0, Math.min(start + scroll, end - height));
  return rows.slice(top, top + height);
}

export function toggleFinding(pane: FindingsPane, state: PlanPanelState, index: number, open?: boolean): PlanPanelState {
  const task = pane.tasks[index];
  if (!task) return state;
  const expanded = new Set(expandedIds(pane, state));
  if (open ?? !expanded.has(task.id)) expanded.add(task.id);
  else expanded.delete(task.id);
  return { sessionId: pane.sessionId, cursor: index, top: 0, expanded };
}

export function findingsKey(pane: FindingsPane, state: PlanPanelState, chord: string): PanelKeyResult<PlanPanelState> {
  const count = pane.tasks.length;
  if (!count) return unhandled(state);
  if (["up", "down"].includes(chord)) {
    const cursor = (state.cursor + (chord === "up" ? -1 : 1) + count) % count;
    return handled({ ...state, cursor, top: 0 });
  }
  if (["pageup", "pagedown"].includes(chord)) {
    const top = Math.max(0, state.top + (chord === "pageup" ? -1 : 1));
    return handled({ ...state, top });
  }
  if (["enter", "space"].includes(chord)) return handled(toggleFinding(pane, state, state.cursor));
  if (["+", "-", "right", "left"].includes(chord)) {
    return handled(toggleFinding(pane, state, state.cursor, chord === "+" || chord === "right"));
  }
  return unhandled(state);
}

export function findingsView(input: PlanViewInput, pane: FindingsPane): PanelFrameInput {
  const { ink, columns, rows, focused, state } = input;
  const visible = visibleFindings(pane, state, columns, panelBodyHeight(rows));
  const body = visible.map(row => {
    if (focused && !row.detail && state.cursor === row.index) return ink.selectedRow(row.text, panelBodyWidth(columns));
    return ink.fg(row.detail ? "muted" : "foreground", row.text);
  });
  return {
    ink, columns, rows, title: "Findings", counter: `${pane.tasks.length} confirmed`,
    borderColor: "border", titleColor: "foreground", hints: ["+/- details", "ctrl+H hide", "ctrl+P all"],
    body: body.length ? body : [ink.fg("muted", pane.emptyText)],
  };
}

import { findingsPanelTitle, findingsWorkType, visibleFindingItems, type FindingsPane } from "../../ui-core/rendering/findings-view.js";
import { wrapPlanText } from "../../ui-core/rendering/plan-view.js";
import { reconcileTaskDisclosure, setTaskDisclosure, type TaskDisclosureState } from "../../ui-core/rendering/task-disclosure.js";
import { panelBodyHeight, panelBodyWidth, type PanelFrameInput } from "./panel-frame.js";
import type { PlanPanelState, PlanViewInput } from "./plan-panel.js";
import { handled, unhandled, type PanelKeyResult } from "./panel-effect.js";

interface Row {
  readonly index: number;
  readonly text: string;
  readonly detail: boolean;
  readonly heading: boolean;
  readonly selected: boolean;
}

const initial: TaskDisclosureState = { planKey: "", selectedId: undefined, expanded: new Set() };

function selection(pane: FindingsPane, state: PlanPanelState) {
  const disclosure = reconcileTaskDisclosure(state.findings ?? initial, pane, pane.rows);
  const items = visibleFindingItems(pane, disclosure.collapsedSections);
  const cursor = Math.max(0, items.findIndex(item => item.id === disclosure.selectedId));
  return { items, cursor, disclosure };
}

export function findingRows(pane: FindingsPane, state: PlanPanelState, columns: number): Row[] {
  const { items, cursor, disclosure } = selection(pane, state);
  const rows: Row[] = [];
  items.forEach((item, index) => {
    const { heading, id } = item;
    const open = heading ? !disclosure.collapsedSections?.has(id) : disclosure.expanded.has(id);
    const prefix = heading ? "" : "  ";
    const width = Math.max(1, panelBodyWidth(columns) - prefix.length - 2);
    const symbol = open ? "-" : "+";
    const row = { index, heading, selected: index === cursor };
    wrapPlanText(item.title, width).forEach((line, i) => {
      rows.push({ ...row, text: `${prefix}${i ? " " : symbol} ${line}`, detail: false });
    });
    if (!open || !item.note) return;
    for (const line of wrapPlanText(item.note, width)) rows.push({ ...row, text: `    ${line}`, detail: true });
  });
  return rows;
}

function windowTop(rows: readonly Row[], state: PlanPanelState, height: number): number {
  if (state.scrollTop !== undefined) {
    const top = Math.max(0, Math.min(rows.length - height, state.scrollTop));
    if (rows.slice(top, top + height).some(row => row.selected)) return top;
  }
  const start = Math.max(0, rows.findIndex(row => row.selected));
  const next = rows.findIndex((row, i) => i > start && !row.selected);
  const end = next < 0 ? rows.length : next;
  return Math.max(0, Math.min(start + state.top, end - height));
}

export function visibleFindings(pane: FindingsPane, state: PlanPanelState, columns: number, height: number): Row[] {
  const rows = findingRows(pane, state, columns);
  const top = windowTop(rows, state, height);
  return rows.slice(top, top + height);
}

export function scrollFindings(pane: FindingsPane, state: PlanPanelState, width: number, height: number, delta: number): PlanPanelState {
  const rows = findingRows(pane, state, width);
  const top = windowTop(rows, state, height);
  const scrollTop = Math.max(0, Math.min(rows.length - height, top + delta));
  if (scrollTop === top) return state;
  const visible = rows.slice(scrollTop, scrollTop + height);
  const { items, disclosure } = selection(pane, state);
  const row = visible.find(row => row.selected) ?? (delta > 0 ? visible.at(-1) : visible[0]);
  if (!row) return state;
  return { cursor: row.index, scrollTop, top: 0, findings: { ...disclosure, selectedId: items[row.index]!.id } };
}

export function toggleFinding(pane: FindingsPane, state: PlanPanelState, index: number, open?: boolean): PlanPanelState {
  const { items, disclosure } = selection(pane, state);
  const task = items[index];
  if (!task) return state;
  return { cursor: index, top: 0, findings: setTaskDisclosure(disclosure, task, open) };
}

export function findingsKey(pane: FindingsPane, state: PlanPanelState, chord: string, height = 10): PanelKeyResult<PlanPanelState> {
  const { items, cursor, disclosure } = selection(pane, state);
  if (!items.length) return unhandled(state);
  if (["up", "down"].includes(chord)) {
    const index = (cursor + (chord === "up" ? -1 : 1) + items.length) % items.length;
    return handled({ cursor: index, top: 0, findings: { ...disclosure, selectedId: items[index]!.id } });
  }
  if (["pageup", "pagedown"].includes(chord)) {
    const step = Math.max(1, height - 1);
    const index = Math.max(0, Math.min(items.length - 1, cursor + (chord === "pageup" ? -step : step)));
    return handled({ cursor: index, top: 0, findings: { ...disclosure, selectedId: items[index]!.id } });
  }
  if (["enter", "space"].includes(chord)) return handled(toggleFinding(pane, state, cursor));
  if (["+", "-", "right", "left"].includes(chord)) {
    return handled(toggleFinding(pane, state, cursor, chord === "+" || chord === "right"));
  }
  return unhandled(state);
}

export function findingsView(input: PlanViewInput, pane: FindingsPane): PanelFrameInput {
  const { ink, columns, rows, focused, state } = input;
  const visible = visibleFindings(pane, state, columns, panelBodyHeight(rows));
  const body = visible.map(row => {
    if (focused && !row.detail && row.selected) return ink.selectedRow(row.text, panelBodyWidth(columns));
    if (row.heading) return ink.bold(ink.fg("cyan", row.text));
    return row.detail ? ink.style(row.text, { fg: "muted", dim: true }) : ink.fg("success", row.text);
  });
  return {
    ink, columns, rows, title: findingsPanelTitle(pane, input.session), counter: `${findingsWorkType(pane)} · ${pane.tasks.length} recorded`,
    borderColor: "border", titleColor: "foreground", metaColor: "muted", hints: ["+/- toggle", "ctrl+H hide", "ctrl+P all"],
    body: body.length ? body : [ink.fg("muted", pane.emptyText)],
  };
}

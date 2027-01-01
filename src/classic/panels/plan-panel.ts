import { findingsDetail, findingsPanelTitle, type PaneDocument } from "../../ui-core/controllers/findings-controller.js";
import { findingRows, findingsKey, findingsView } from "./findings-panel.js";
import type { TaskDisclosureState } from "../../ui-core/rendering/task-disclosure.js";
import type { PlanTask } from "../../store/plan.js";
import {
  activeTaskId,
  formatPlanPagerDocument,
  orderPlanTasksForDisplay,
  planDisplayGoal,
  planStatusColor,
  progressBar,
  progressView,
  taskPaneGlyph,
  taskPaneTitle,
  taskStateColor,
  wrapPlanText,
} from "../../ui-core/rendering/plan-view.js";
import { clipToWidth, padToWidth, sealStyle } from "../render/ansi-text.js";
import { adaptPresenterGlyphs } from "../render/glyphs.js";
import type { InkTheme } from "../render/ink-theme.js";
import { stripAnsi } from "../render/measure.js";
import { listWindow } from "./list-window.js";
import { panelBodyHeight, panelBodyWidth, type PanelFrameInput } from "./panel-frame.js";
import { handled, unhandled, type PanelKeyResult } from "./panel-effect.js";

export interface PlanPanelState {
  readonly findings?: TaskDisclosureState;
  readonly scrollTop?: number;
  readonly cursor: number;
  readonly top: number;
}

export const PLAN_INITIAL_STATE: PlanPanelState = { cursor: 0, top: 0 };

export function planTasks(plan: PaneDocument): readonly PlanTask[] {
  return orderPlanTasksForDisplay(plan.tasks);
}

export interface PlanKeyInput {
  readonly state: PlanPanelState;
  readonly chord: string;
  readonly plan: PaneDocument;
  readonly rows: number;
  readonly focused: boolean;
}

export function planKey(input: PlanKeyInput): PanelKeyResult<PlanPanelState> {
  const { state, chord } = input;
  if (chord === "ctrl+p") {
    return handled(state, {
      kind: "open-pager",
      title: "findings" in input.plan ? findingsPanelTitle(input.plan) : "Plan",
      body: "findings" in input.plan ? findingsDetail(input.plan) : formatPlanPagerDocument(input.plan),
      markdown: "force",
    });
  }
  if (chord === "ctrl+h") return handled(state, { kind: "plan-hide" });
  if (!input.focused) return unhandled(state);
  if ("findings" in input.plan) return findingsKey(input.plan, state, chord, panelBodyHeight(input.rows));

  const count = planTasks(input.plan).length;
  const height = Math.max(1, panelBodyHeight(input.rows) - 1);
  if (["up", "down"].includes(chord)) {
    if (count === 0) return handled(state);
    const cursor = (state.cursor + (chord === "up" ? -1 : 1) + count) % count;
    const window = listWindow({ count, active: cursor, height, previousTop: state.top });
    return handled({ cursor, top: window.top });
  }
  return unhandled(state);
}

export interface PlanViewInput {
  readonly ink: InkTheme;
  readonly session?: { readonly sessionId: string; readonly title?: string | undefined };
  readonly columns: number;
  readonly rows: number;
  readonly plan: PaneDocument;
  readonly state: PlanPanelState;
  readonly focused: boolean;
}

interface PlanRow {
  readonly text: string;
  readonly taskIndex: number;
}

function taskTitleLines(task: PlanTask, width: number): readonly string[] {
  return wrapPlanText(taskPaneTitle(task), Math.max(8, width - 2));
}

export function planBodyRowsWanted(plan: PaneDocument, columns: number, state = PLAN_INITIAL_STATE): number {
  if ("findings" in plan) return Math.max(1, findingRows(plan, state, columns).length);
  const width = panelBodyWidth(columns);
  let rows = 1;
  for (const task of planTasks(plan)) {
    rows += taskTitleLines(task, width).length;
  }
  return rows;
}

function taskRows(input: PlanViewInput, width: number): readonly PlanRow[] {
  const { ink } = input;
  const activeId = activeTaskId(input.plan);
  const rows: PlanRow[] = [];
  planTasks(input.plan).forEach((task, index) => {
    const glyph = adaptPresenterGlyphs(taskPaneGlyph(task), ink.unicode) || " ";
    const token = taskStateColor(task.state);
    const titleToken = task.state === "pending" || task.state === "skipped" ? "foreground" : token;
    const bold = task.state === "in_progress" || task.id === activeId;
    taskTitleLines(task, width).forEach((line, offset) => {
      const head = offset === 0 ? ink.fg(token, glyph) : " ";
      rows.push({ text: `${head} ${ink.style(line, { fg: titleToken, bold })}`, taskIndex: index });
    });
  });
  return rows;
}

export function planView(input: PlanViewInput): PanelFrameInput {
  if ("findings" in input.plan) return findingsView(input, input.plan);
  const { ink, state } = input;
  const width = panelBodyWidth(input.columns);
  const height = panelBodyHeight(input.rows);
  const progress = progressView(input.plan);
  const barWidth = Math.min(12, Math.max(4, width - 8));
  const raw = progressBar(progress.done, progress.total, barWidth);
  const filled = raw.length - raw.replace(/█/g, "").length;
  const complete = progress.total > 0 && progress.done === progress.total;
  const bar = `${ink.fg(complete ? "success" : "cyan", adaptPresenterGlyphs(raw.slice(0, filled), ink.unicode))}${ink.fg(
    "muted",
    adaptPresenterGlyphs(raw.slice(filled), ink.unicode),
  )}`;
  const percent = progress.total === 0 ? 0 : Math.round((progress.done / progress.total) * 100);

  const rows = taskRows(input, width);
  const cursorRow = Math.max(0, rows.findIndex((row) => row.taskIndex === state.cursor));
  const window = listWindow({
    count: rows.length,
    active: cursorRow,
    height: Math.max(1, height - 1),
    previousTop: state.top,
  });

  const body: string[] = [
    sealStyle(
      clipToWidth(
        `${bar}  ${ink.style(`${percent}%`, { fg: planStatusColor(input.plan.status), bold: true })}`,
        width,
        ink.glyphs.ellipsis,
      ),
    ),
  ];

  for (const row of rows.slice(window.top, window.top + window.height)) {
    const active = input.focused && row.taskIndex === state.cursor;
    const text = clipToWidth(row.text, width, ink.glyphs.ellipsis);
    body.push(active ? ink.selectedRow(stripAnsi(text), width) : sealStyle(padToWidth(text, width)));
  }

  return {
    ink,
    columns: input.columns,
    rows: input.rows,
    title: `Tasks · ${planDisplayGoal(input.plan, input.session)}`,
    borderColor: "border",
    titleColor: "foreground",
    metaColor: "muted",
    counter: `${progress.done}/${progress.total} done`,
    hints: [
      "ctrl+H hide",
      "ctrl+P detail",
      ...(window.clippedAbove || window.clippedBelow
        ? [`${ink.glyphs.scrollUp}${ink.glyphs.scrollDown} task`]
        : []),
    ],
    body: body.slice(0, Math.max(0, height)),
  };
}

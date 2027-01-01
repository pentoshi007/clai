import { renderColumns } from "./text-width.js";
import type { PaneDocument } from "../controllers/findings-controller.js";
import type { PlanTask } from "../../store/plan.js";
import { activeTaskId, wrapPlanText } from "./plan-view.js";
import { isFindingHeading, visibleFindingItems } from "./findings-view.js";

export const TASK_DISCLOSURE_BUTTON_WIDTH = 1;

export interface TaskDisclosureState {
  readonly planKey: string;
  readonly expanded: ReadonlySet<string>;
  readonly collapsedSections?: ReadonlySet<string>;
  readonly selectedId: string | undefined;
  readonly keyboardFocusVisible?: boolean;
}

export function taskDetailText(task: PlanTask): string {
  const jobLabel = task.jobId
    ? `job=${task.jobId}${task.processId ? ` pid=${task.processId}` : ""}`
    : undefined;
  return [jobLabel, task.note?.trim()].filter(Boolean).join(" · ");
}

export function hasTaskDetails(task: PlanTask): boolean {
  return Boolean(task.note?.trim() || task.jobId);
}

export function wrapTaskDisclosureTitle(title: string, width: number, expandable: boolean): string[] {
  const lines = wrapPlanText(title, Math.max(1, width - 5));
  if (!expandable) return lines;
  const last = lines[lines.length - 1]!;
  const finalWidth = Math.max(1, width - 6 - TASK_DISCLOSURE_BUTTON_WIDTH);
  if (renderColumns(last) <= finalWidth) return lines;
  const space = last.lastIndexOf(" ");
  if (space > 0 && renderColumns(last.slice(space + 1)) <= finalWidth) {
    return [...lines.slice(0, -1), last.slice(0, space), last.slice(space + 1)];
  }
  return [...lines.slice(0, -1), ...wrapPlanText(last, finalWidth)];
}

function disclosureKey(plan: PaneDocument | undefined): string {
  if (!plan) return "";
  return JSON.stringify([plan.sessionId, "findings" in plan ? "findings" : plan.createdAt]);
}

export function reconcileTaskDisclosure(
  state: TaskDisclosureState,
  plan: PaneDocument | undefined,
  displayTasks: readonly PlanTask[],
): TaskDisclosureState {
  const planKey = disclosureKey(plan);
  const samePlan = state.planKey === planKey;
  const collapsedSections = samePlan ? state.collapsedSections : undefined;
  const visible = plan && "findings" in plan ? visibleFindingItems(plan, collapsedSections) : displayTasks;
  const preferred = (plan ? activeTaskId(plan) : undefined) ?? visible[0]?.id;
  const selectedId = samePlan && visible.some(task => task.id === state.selectedId)
    ? state.selectedId
    : preferred && visible.some(task => task.id === preferred) ? preferred : visible[0]?.id;
  const expanded = new Set(displayTasks.filter((task) => samePlan && state.expanded.has(task.id) && hasTaskDetails(task)).map((task) => task.id));
  if (samePlan && selectedId === state.selectedId && expanded.size === state.expanded.size) return state;
  return { planKey, selectedId, expanded, ...(collapsedSections ? { collapsedSections } : {}), keyboardFocusVisible: samePlan && state.keyboardFocusVisible === true };
}

export function setTaskDisclosure(
  state: TaskDisclosureState,
  task: PlanTask,
  expanded?: boolean,
): TaskDisclosureState {
  if (isFindingHeading(task)) {
    const collapsedSections = new Set(state.collapsedSections);
    if (expanded ?? collapsedSections.has(task.id)) collapsedSections.delete(task.id);
    else collapsedSections.add(task.id);
    return { ...state, selectedId: task.id, collapsedSections };
  }
  if (!hasTaskDetails(task)) return state;
  const next = new Set(state.expanded);
  if (expanded ?? !next.has(task.id)) next.add(task.id);
  else next.delete(task.id);
  return { ...state, selectedId: task.id, expanded: next };
}

export function setAllTaskDisclosure(
  state: TaskDisclosureState,
  tasks: readonly PlanTask[],
  expanded: boolean,
): TaskDisclosureState {
  const headings = tasks.filter(isFindingHeading);
  const collapsedSections = new Set(expanded ? [] : headings.map(task => task.id));
  return {
    ...state, ...(headings.length ? { collapsedSections } : {}),
    expanded: new Set(expanded ? tasks.filter(hasTaskDetails).map(task => task.id) : []),
  };
}

export function moveTaskSelection(
  state: TaskDisclosureState,
  tasks: readonly PlanTask[],
  delta: number,
): TaskDisclosureState {
  if (tasks.length === 0) return state;
  const current = Math.max(0, tasks.findIndex((task) => task.id === state.selectedId));
  const index = Math.max(0, Math.min(tasks.length - 1, current + delta));
  return { ...state, selectedId: tasks[index]!.id };
}

export function taskDisclosureSummary(tasks: readonly PlanTask[], expanded: ReadonlySet<string>): {
  readonly total: number;
  readonly expanded: number;
} {
  let total = 0;
  let count = 0;
  for (const task of tasks) {
    if (!hasTaskDetails(task)) continue;
    total += 1;
    if (expanded.has(task.id)) count += 1;
  }
  return { total, expanded: count };
}


import type {
  PlanStatus,
  PlanTask,
  SessionPlan,
  TaskState,
} from "../../store/plan.js";
import { findingsDetail, findingsPanelTitle, type PaneDocument } from "../controllers/findings-controller.js";
import { foregroundActiveTask, isAgentTaskList, planProgress, shortenPlanGoal } from "../../store/plan.js";
import { DEFAULT_JOB_TITLE, LEGACY_RESPONDER_TITLE_PREFIX, looksLikeCommandLabel } from "../../tools/jobs/title.js";
import { graphemes, renderColumns } from "./text-width.js";
import { sanitizeDisplayText } from "./sanitize-display.js";

export interface PlanProgressView {
  readonly done: number;
  readonly total: number;
  readonly label: string;
}

export const TASK_GLYPH: Record<TaskState, string> = {
  pending: "○",
  in_progress: "◉",
  done: "✓",
  failed: "✗",
  skipped: "–",
};

export const TASK_STATE_LABEL: Record<TaskState, string> = {
  pending: "pending",
  in_progress: "active",
  done: "done",
  failed: "failed",
  skipped: "skipped",
};

export const STATUS_LABEL: Record<PlanStatus, string> = {
  draft: "draft",
  approved: "approved",
  in_progress: "in progress",
  completed: "completed",
  abandoned: "abandoned",
};

export type PlanColorToken =
  | "muted"
  | "foreground"
  | "accent"
  | "success"
  | "activity"
  | "cyan"
  | "magenta"
  | "mode"
  | "response"
  | "diffDel";

export function planStatusColor(status: PlanStatus): PlanColorToken {
  switch (status) {
    case "completed":
      return "success";
    case "in_progress":
    case "approved":
      return "activity";
    case "draft":
      return "cyan";
    case "abandoned":
      return "muted";
    default:
      return "foreground";
  }
}

export function taskStateColor(state: TaskState): PlanColorToken {
  switch (state) {
    case "done":
      return "success";
    case "in_progress":
      return "activity";
    case "failed":
      return "diffDel";
    case "skipped":
      return "muted";
    case "pending":
    default:
      return "foreground";
  }
}

export function progressView(plan: SessionPlan): PlanProgressView {
  const { done, total } = planProgress(plan);
  if (total === 0) return { done: 0, total: 0, label: "no tasks" };
  if (done === total) return { done, total, label: `${done}/${total} complete` };
  return { done, total, label: `${done}/${total} tasks` };
}

export function progressBar(done: number, total: number, width: number): string {
  const w = Math.max(4, Math.min(24, Math.floor(width)));
  if (total <= 0) return "░".repeat(w);
  const filled = Math.max(0, Math.min(w, Math.round((done / total) * w)));
  return `${"█".repeat(filled)}${"░".repeat(w - filled)}`;
}

export function planStatusChip(status: PlanStatus): string {
  switch (status) {
    case "draft":
      return "DRAFT";
    case "approved":
      return "READY";
    case "in_progress":
      return "ACTIVE";
    case "completed":
      return "DONE";
    case "abandoned":
      return "DROPPED";
    default: {
      const _exhaustive: never = status;
      return String(_exhaustive).toUpperCase() || "PLAN";
    }
  }
}

export function taskStateChip(state: TaskState): string {
  switch (state) {
    case "in_progress":
      return "ACTIVE";
    case "done":
      return "DONE";
    case "failed":
      return "FAIL";
    case "skipped":
      return "SKIP";
    case "pending":
    default:
      return "TODO";
  }
}

export function taskLabel(task: PlanTask): string {
  return `${TASK_GLYPH[task.state]} ${task.id}  ${task.title}`;
}

export function activeTaskId(plan: PaneDocument): string | undefined {
  return "findings" in plan ? undefined : foregroundActiveTask(plan)?.id;
}

export function orderPlanTasksForDisplay(tasks: readonly PlanTask[]): PlanTask[] {
  const positions = new Map(tasks.map((task, index) => [task.id, index]));
  const earlyResponders = new Map<string, PlanTask[]>();
  const roots: PlanTask[] = [];

  for (const [index, task] of tasks.entries()) {
    const parentId = task.parentTaskId;
    if (!task.responderOwned || !parentId || (positions.get(parentId) ?? -1) <= index) {
      roots.push(task);
      continue;
    }
    const siblings = earlyResponders.get(parentId) ?? [];
    siblings.push(task);
    earlyResponders.set(parentId, siblings);
  }

  if (!earlyResponders.size) return roots;
  const ordered: PlanTask[] = [];
  const append = (task: PlanTask): void => {
    ordered.push(task);
    const children = earlyResponders.get(task.id);
    if (!children) return;
    earlyResponders.delete(task.id);
    for (const child of children) append(child);
  };
  for (const root of roots) append(root);
  return ordered;
}

export function taskRowColor(task: PlanTask): PlanColorToken {
  return taskStateColor(task.state);
}

const RESPONDER_GLYPH: Record<TaskState, string> = {
  pending: "◌",
  in_progress: "⟳",
  done: "✓",
  failed: "✗",
  skipped: "–",
};

export function taskGlyph(task: PlanTask): string {
  const glyphs = task.responderOwned ? RESPONDER_GLYPH : TASK_GLYPH;
  return glyphs[task.state] ?? "○";
}

export function taskPaneGlyph(task: PlanTask): string {
  return task.responderOwned && task.state === "failed" ? "" : taskGlyph(task);
}

function planBreakIndex(line: string, next: string): number {
  const space = line.lastIndexOf(" ");
  return next === " " || space <= 0 ? line.length : space;
}

export function wrapPlanText(text: string, width: number): string[] {
  const clean = sanitizeDisplayText(text).replace(/\s+/g, " ").trim();
  const max = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 1;
  if (renderColumns(clean) <= max) return [clean];
  const lines: string[] = [];
  let line = "";
  let columns = 0;
  for (const { segment } of graphemes.segment(clean)) {
    const piece = renderColumns(segment) > max ? "…" : segment;
    const size = renderColumns(piece);
    while (line && columns + size > max) {
      const split = planBreakIndex(line, piece);
      lines.push(line.slice(0, split).trimEnd());
      line = line.slice(split).trimStart();
      columns = renderColumns(line);
    }
    if (line || piece !== " ") {
      line += piece;
      columns += size;
    }
  }
  if (line) lines.push(line.trimEnd());
  return lines;
}

export function cleanTaskTitle(task: PlanTask): string {
  let title = task.title.replace(/\s+/g, " ").trim();
  const id = task.id.trim();
  if (!id) return title;
  const re = new RegExp(
    `^\\[?${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]?\\s*[:.\\-)–—]\\s*`,
    "i",
  );
  title = title.replace(re, "");
  if (task.responderOwned && LEGACY_RESPONDER_TITLE_PREFIX.test(title)) {
    const label = title.replace(LEGACY_RESPONDER_TITLE_PREFIX, "").trim();
    return label && !looksLikeCommandLabel(label) ? label : DEFAULT_JOB_TITLE;
  }
  return title || task.title.trim();
}

export function taskPaneTitle(task: PlanTask): string {
  const title = cleanTaskTitle(task);
  if (task.responderOwned) return `↳ Responder: ${title}`;
  return task.parentTaskId ? `↳ ${title}` : title;
}

function taskDetailBlock(task: PlanTask, index: number): string[] {
  const steps = (task.steps ?? []).map((step, position) => `${position + 1}. ${step}`);
  const acceptance = task.acceptanceCriteria?.trim();
  if (steps.length === 0 && !acceptance) return [];
  return [
    `### ${index + 1}. ${cleanTaskTitle(task)}`,
    ...(steps.length > 0 ? ["", ...steps] : []),
    ...(acceptance ? ["", `**Done when:** ${acceptance}`] : []),
  ];
}

interface SessionHeading {
  readonly sessionId: string;
  readonly title?: string | undefined;
}

export function planDisplayGoal(plan: SessionPlan, session?: SessionHeading): string {
  const goal = plan.goal.trim();
  const placeholder = !goal || /^tasks?$/i.test(goal);
  if (isAgentTaskList(plan) && (placeholder || plan.meta?.inferredGoal)) {
    const title = session?.sessionId === plan.sessionId && session.title ? sanitizeDisplayText(session.title).trim() : "";
    if (title && !/^tasks?$/i.test(title)) return shortenPlanGoal(title);
    if (placeholder) {
      const first = plan.tasks.find(task => !task.responderOwned && !task.parentTaskId);
      if (first) return shortenPlanGoal(cleanTaskTitle(first));
    }
  }
  return goal || "Untitled plan";
}

export function planPagerContent(plan: PaneDocument, session: SessionHeading): { title: string; body: string } {
  if ("findings" in plan) return { title: findingsPanelTitle(plan, session), body: findingsDetail(plan, session) };
  const goal = planDisplayGoal(plan, session);
  return { title: `Plan · ${goal}`, body: formatPlanPagerDocument(plan, goal) };
}

export function formatPlanPagerDocument(plan: SessionPlan, goal = planDisplayGoal(plan)): string {
  const { done, total } = planProgress(plan);
  const tasksOnly = isAgentTaskList(plan);
  const updated = plan.updatedAt.replace("T", " ").slice(0, 19);
  const lines: string[] = [];

  lines.push(`# ${goal}`);
  lines.push("");
  lines.push("| | |");
  lines.push("| --- | --- |");
  const status = tasksOnly && plan.status === "approved" ? "ready" : STATUS_LABEL[plan.status];
  lines.push(`| **Status** | ${status} |`);
  lines.push(`| **Progress** | ${done}/${total} tasks |`);
  lines.push(`| **Kind** | ${plan.kind || "general"} |`);
  lines.push(`| **Updated** | ${updated} |`);
  lines.push("");

  const detail = plan.detail.trim();
  if (detail) {
    lines.push("## Approach");
    lines.push("");
    const looksMd =
      /^#{1,6}\s/m.test(detail) ||
      /^[-*]\s/m.test(detail) ||
      /```/.test(detail) ||
      /\*\*/.test(detail);
    if (looksMd) {
      lines.push(detail);
    } else {
      for (const raw of detail.split(/\r?\n/)) {
        const line = raw.replace(/\t/g, "  ").trimEnd();
        lines.push(line.length === 0 ? "" : line);
      }
    }
    lines.push("");
  }

  if (!tasksOnly) lines.push(`## Tasks (${total})`, "");

  if (plan.tasks.length === 0) {
    lines.push("*No tasks yet.*");
  } else {
    lines.push("| # | State | Task | Id |");
    lines.push("| ---: | --- | --- | --- |");
    plan.tasks.forEach((task, i) => {
      const glyph = TASK_GLYPH[task.state] ?? "○";
      const state = TASK_STATE_LABEL[task.state] ?? task.state;
      const title = cleanTaskTitle(task).replace(/\|/g, "\\|");
      const note = task.note?.trim()
        ? `<br>*${task.note.trim().replace(/\|/g, "\\|")}*`
        : "";
      lines.push(
        `| ${i + 1} | ${glyph} ${state} | ${title}${note} | \`${task.id}\` |`,
      );
    });
  }

  const detailBlocks = plan.tasks.map(taskDetailBlock).filter((block) => block.length > 0);
  if (detailBlocks.length > 0) {
    lines.push("", "## Task details");
    for (const block of detailBlocks) lines.push("", ...block);
  }

  lines.push("");
  lines.push("---");
  lines.push("");
  if (plan.status === "draft") {
    lines.push(
      "**Next:** `y` / `i` or `/implement` to run · `s` + feedback to revise · `n` discard · or refine in chat.",
    );
  } else if (plan.status === "approved" || plan.status === "in_progress") {
    lines.push(tasksOnly ? "The agent updates tasks as work progresses." : "Plan is **approved** — the agent marks tasks as they complete.");
  } else if (plan.status === "completed") {
    lines.push("All tasks **completed**.");
  } else {
    lines.push(`Plan status: **${STATUS_LABEL[plan.status]}**.`);
  }
  lines.push("");
  lines.push("`q`/`Esc` close · `↑↓` scroll · `ctrl+R` search");

  return lines.join("\n");
}

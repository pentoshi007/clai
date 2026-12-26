import chalk from "chalk";
import type { SessionPlan, PlanTask, TaskState } from "../store/plan.js";
import { brandHex } from "../ui-core/rendering/theme.js";
import type { Identity } from "../identity.js";

const CHECKBOX: Record<TaskState, string> = {
  pending: "[ ]",
  in_progress: "[~]",
  done: "[x]",
  failed: "[!]",
  skipped: "[-]",
};

function stateColor(state: TaskState, identity?: Identity): (s: string) => string {
  switch (state) {
    case "pending": return chalk.gray;
    case "in_progress": return chalk.hex(brandHex("dark", identity));
    case "done": return chalk.green;
    case "failed": return chalk.red;
    case "skipped": return chalk.dim;
  }
}

function renderTaskLine(task: PlanTask, index: number, identity?: Identity): string {
  const color = stateColor(task.state, identity);
  const box = color(CHECKBOX[task.state]);
  const num = chalk.dim(`${index + 1}.`);
  const titleText = task.parentTaskId ? `↳ ${task.title}` : task.title;
  const title = task.state === "done" ? chalk.dim(titleText) : titleText;
  const job = task.jobId
    ? chalk.dim(` [job=${task.jobId}${task.processId ? ` pid=${task.processId}` : ""}]`)
    : "";
  const note = task.note ? chalk.dim(` — ${task.note}`) : "";
  return `  ${box} ${num} ${title}${job}${note}`;
}

export function renderPlanChecklist(plan: SessionPlan, identity?: Identity): string {
  const done = plan.tasks.filter((t) => t.state === "done").length;
  const total = plan.tasks.length;
  const lines: string[] = [];
  lines.push(
    chalk.bold(`  📋 ${plan.goal}`) +
      chalk.dim(`  [${done}/${total}]`),
  );
  plan.tasks.forEach((task, i) => lines.push(renderTaskLine(task, i, identity)));
  return lines.join("\n");
}

export function renderPlanDocument(plan: SessionPlan): string {
  const done = plan.tasks.filter((t) => t.state === "done").length;
  const total = plan.tasks.length;
  const lines: string[] = [];
  lines.push(chalk.bold.underline(`Plan: ${plan.goal}`));
  lines.push(
    chalk.dim(
      `kind: ${plan.kind}  ·  status: ${plan.status}  ·  progress: ${done}/${total}  ·  updated: ${plan.updatedAt.replace("T", " ").slice(0, 19)}`,
    ),
  );
  lines.push("");
  if (plan.detail.trim()) {
    lines.push(chalk.bold("Approach"));
    for (const line of plan.detail.split(/\r?\n/)) {
      lines.push(`  ${line}`);
    }
    lines.push("");
  }
  lines.push(chalk.bold("Tasks"));
  plan.tasks.forEach((task, i) => lines.push(renderTaskLine(task, i)));
  lines.push("");
  lines.push(
    chalk.dim(
      plan.status === "approved" || plan.status === "in_progress"
        ? "Approved. The agent is following this plan; tasks are marked as they complete."
        : "Accept the plan to run it, Suggest changes to revise, View for full text, or Discard. (/implement and /discard also work.)",
    ),
  );
  return lines.join("\n");
}

export function renderPlanSidePane(plan: SessionPlan, columns: number, identity?: Identity): string | undefined {
  const PANE_WIDTH = 34;
  if (columns < PANE_WIDTH + 24) return undefined;
  const done = plan.tasks.filter((t) => t.state === "done").length;
  const total = plan.tasks.length;
  const inner = PANE_WIDTH - 2;
  const top = "╭" + "─".repeat(inner) + "╮";
  const bottom = "╰" + "─".repeat(inner) + "╯";
  const rows: string[] = [top];
  const header = fit(`Plan  [${done}/${total}]`, inner - 2);
  rows.push("│ " + chalk.bold(header.padEnd(inner - 2)) + " │");
  rows.push("│" + " ".repeat(inner) + "│");
  plan.tasks.forEach((task) => {
    const color = stateColor(task.state, identity);
    const box = CHECKBOX[task.state];
    const text = fit(`${box} ${task.title}`, inner - 2);
    rows.push("│ " + color(text.padEnd(inner - 2)) + " │");
  });
  rows.push(bottom);
  return rows.join("\n");
}

function fit(text: string, width: number): string {
  if (width <= 0) return "";
  if (text.length <= width) return text;
  if (width === 1) return "…";
  return text.slice(0, width - 1) + "…";
}

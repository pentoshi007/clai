import {
  foregroundRemaining,
  planProgress,
  responderOpenTasks,
} from "../store/plan.js";
import { loadSessionPlan } from "./session-plan.js";
import { jobManager } from "../tools/jobs.js";
import type { SessionPolicy } from "./session-policy.js";
import type { ChatMessage } from "../types.js";

function taskIcon(state: import("../store/plan.js").TaskState): string {
  if (state === "done") return "✓";
  if (state === "in_progress") return "▶";
  if (state === "failed") return "✗";
  if (state === "skipped") return "↷";
  return "·";
}

function planSummary(plan: import("../store/plan.js").SessionPlan): string[] {
  const lines = ["## Plan Status", `Goal: ${plan.goal}`];
  for (const task of plan.tasks) {
    const note = task.note ? ` — ${task.note}` : "";
    lines.push(`  ${taskIcon(task.state)} [${task.id}] (${task.state}) ${task.title}${note}`);
  }
  const remaining = foregroundRemaining(plan);
  const active = remaining.find(task => task.state === "in_progress");
  const next = remaining[0];
  if (active) lines.push(`\nResume open task first: ${active.id} — "${active.title}" (do not skip to later tasks).`);
  else if (next) lines.push(`\nNext task to resume: ${next.id} — "${next.title}"`);
  const progress = planProgress(plan);
  lines.push(`\nProgress: ${progress.done}/${progress.total} tasks done.`);
  const children = responderOpenTasks(plan).map(task => `[${task.id}] ${task.title}`);
  if (children.length) lines.push(`\nResponder subtasks still open (they advance on their own): ${children.join(", ")}`);
  return lines;
}

function jobSummary(sessionId: string): string[] {
  const running = jobManager.getRunningJobs(sessionId);
  const jobs = running.length ? running.slice(0, 8) : jobManager.getRecentJobs(8, sessionId).slice(0, 5);
  if (!jobs.length) return [];
  const icon = running.length ? "▶" : "·";
  return [
    "\n## Background Jobs",
    ...jobs.map(job => `  ${icon} [${job.id}] ${job.status} — ${(job.commandDisplay || job.command).slice(0, 80)}`),
    "On continue: shell.jobs / shell.tail relevant ids before re-running the same work.",
  ];
}

export async function buildRichStopSummary(messages: ChatMessage[], session: SessionPolicy, steps: number): Promise<string> {
  const plan = await loadSessionPlan(session).catch(() => undefined);
  const reason = steps > 0 ? " (user chose stop, or a hard limit was reached)" : "";
  const parts = [`Session paused after ${steps} steps${reason}.\n`];
  if (plan) parts.push(...planSummary(plan));
  parts.push(...jobSummary(session.sessionId));
  const tools = messages.filter(message => message.role === "tool").slice(-20);
  if (tools.length) parts.push("\n## Key Findings So Far");
  for (const message of tools) {
    const firstLine = message.content.split("\n", 1)[0] ?? "";
    const name = firstLine.match(/^Tool (\S+) result/)?.[1];
    parts.push(`- ${name ? `${name}: ` : ""}${firstLine.slice(0, 150)}`);
  }
  parts.push("\n## To Resume", session.identity === "hacker"
    ? 'Type "continue" to resume after checking outstanding work and results.'
    : 'Type "continue" to pick up mid-work: re-check jobs and the open task, harvest results, then proceed — do not mark tasks done without evidence.');
  return parts.join("\n");
}

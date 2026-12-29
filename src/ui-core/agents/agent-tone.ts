import type { SubagentRun, SubagentStatus } from "../../agent/subagents/types.js";
import type { Theme } from "../rendering/theme.js";

export type AgentTone = "idle" | "active" | "done" | "failed";

const STATUS_TONE: Readonly<Record<SubagentStatus, AgentTone>> = {
  running: "active", stopping: "active", paused: "active",
  completed: "done", partial: "done", stopped: "done",
  error: "failed",
};

export const AGENT_TONE_TOKEN = {
  idle: "strongForeground",
  active: "activity",
  done: "success",
  failed: "diffDel",
} as const satisfies Readonly<Record<AgentTone, keyof Theme>>;

export const subagentTone = (run: Pick<SubagentRun, "status">): AgentTone => STATUS_TONE[run.status];

export function statusTone(status: string): AgentTone | undefined {
  return Object.hasOwn(STATUS_TONE, status) ? STATUS_TONE[status as SubagentStatus] : undefined;
}

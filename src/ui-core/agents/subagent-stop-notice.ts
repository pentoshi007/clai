import type { SubagentStopOutcome } from "../../agent/subagents/manager.js";

export interface SubagentStopNotice {
  readonly level: "info" | "warn";
  readonly text: string;
}

export const SUBAGENT_STOP_NOTICE: Readonly<Record<SubagentStopOutcome, SubagentStopNotice>> = {
  stopping: { level: "info", text: "Stop requested" },
  stopped: { level: "info", text: "Stopped" },
  integrating: { level: "warn", text: "Merging completed changes; stop after integration" },
  idle: { level: "warn", text: "Not running; nothing to stop" },
};

import type { AgentEvent } from "../events.js";
import { createTurnOutcome } from "../turn-outcome.js";
import { pauseDescription } from "./handoff.js";
import { promptBlockText } from "./mailbox.js";
import type { SubagentFollowup, SubagentMessage, SubagentRun } from "./types.js";

const DIRECTION = /^(?:Parent|User) direction: ([\s\S]+)$/;
const FOLLOWUP = /^(?:Parent|User) follow-up for attempt \d+:\n([\s\S]+)$/;
const SETTLEMENT = /^(completed|partial|paused|stopped|error) · attempt \d+(?:\n([\s\S]*))?$/;
const REPORT_HEADING = "\n## Report\n";

const sender = (from: SubagentMessage["from"] | undefined): string => (from === "user" ? "User" : "Parent");

export function directionNotice(message: SubagentMessage): string {
  return `${sender(message.from)} direction: ${promptBlockText(message.text, message.context)}`;
}

export function followupNotice(attempt: number, followup: SubagentFollowup): string {
  return `${sender(followup.from)} follow-up for attempt ${attempt}:\n${promptBlockText(followup.prompt ?? "", followup.context)}`;
}

export function attemptStarted(run: SubagentRun, followup?: SubagentFollowup): AgentEvent {
  if (followup?.prompt) return { type: "turn-start", prompt: promptBlockText(followup.prompt, followup.context) };
  const prompt = promptBlockText(run.prompt, run.context);
  return run.attempt > 1 && run.recovery !== "fresh" ? { type: "turn-start", prompt, displayPrompt: null } : { type: "turn-start", prompt };
}

function settled(status: string, detail: string): AgentEvent {
  if (status === "completed" || status === "partial") {
    const outcome = createTurnOutcome({ status: status === "completed" ? "succeeded" : "partial", answer: detail, steps: 0, remainingCriteria: [] });
    return { type: "turn-end", outcome, finalAnswer: detail, steps: 0 };
  }
  if (status === "error") return { type: "turn-error", message: detail || "The subagent failed." };
  if (status === "paused") return { type: "turn-aborted", notice: `Paused · ${detail || "waiting for direction"}. Send a message to continue.` };
  return { type: "turn-aborted", notice: detail || "Stopped." };
}

export function attemptSettled(run: SubagentRun): AgentEvent {
  if (run.status === "paused") return settled(run.status, run.pause ? pauseDescription(run.pause) : "");
  return settled(run.status, (run.status === "completed" || run.status === "partial" ? run.report : run.error) ?? "");
}

export function noticeEvent(text: string): AgentEvent | undefined {
  const direction = DIRECTION.exec(text);
  if (direction) return { type: "user-steer", text: direction[1]! };
  const settlement = SETTLEMENT.exec(text);
  if (!settlement) return undefined;
  const [, status, body = ""] = settlement;
  const report = body.indexOf(REPORT_HEADING);
  return settled(status!, status === "completed" || status === "partial"
    ? body.slice(report < 0 ? 0 : report + REPORT_HEADING.length).trim()
    : body.split("\n")[0]!.trim());
}

export function followupPrompt(text: string): string | undefined {
  return FOLLOWUP.exec(text)?.[1];
}

import type { AgentEvent } from "../../agent/events.js";
import { formatToolArgs } from "../../agent/parser/arg-formatting.js";
import { attemptSettled, attemptStarted, followupPrompt, noticeEvent } from "../../agent/subagents/lifecycle-events.js";
import type { SubagentRun } from "../../agent/subagents/types.js";
import type { ToolCall } from "../../types.js";
import { fileChangesFromToolArgs } from "../state/hydrate/from-messages.js";
import type { LoggedSubagentEvent } from "./subagent-activity-log.js";

export interface ReplayedActivity {
  readonly attempt: number;
  readonly event: AgentEvent;
  readonly timestamp?: number | undefined;
}

type AttemptLookup = (attempt: number) => SubagentRun | undefined;

const TOOL_CALL = /^Calling ([\w.-]+):\s*([\s\S]*)$/;
const TOOL_RESULT = /^(Success|Error):\s?([\s\S]*)$/;
const PARTIAL_REPORT = /^Status:\s*partial\b/i;
const DENIED = /^(?:Tool denied|Write denied|Command denied|Denied by|Blocked)\b/;

function parseCall(name: string, json: string): ToolCall | undefined {
  try {
    const args: unknown = JSON.parse(json);
    return args && typeof args === "object" && !Array.isArray(args) ? { name, args: args as ToolCall["args"] } : undefined;
  } catch {
    return undefined;
  }
}

class AttemptReplay {
  readonly events: AgentEvent[] = [];
  private tools = 0;
  private open: { readonly id: string; readonly name: string; readonly call: ToolCall | undefined } | undefined;
  private lastText: string | undefined;
  settled = false;

  assistant(text: string): void {
    this.lastText = text.trim();
    this.events.push({ type: "assistant-message", text });
  }

  tool(text: string): void {
    const started = TOOL_CALL.exec(text);
    if (started) return this.startTool(started[1]!, started[2]!);
    const result = TOOL_RESULT.exec(text);
    if (!result || !this.open) return;
    this.settleTool(this.open, result[1] === "Success", result[2]!.trim());
    this.open = undefined;
  }

  private startTool(name: string, json: string): void {
    this.tools += 1;
    const id = `tool-${this.tools}`;
    const call = parseCall(name, json);
    this.open = { id, name, call };
    this.events.push({ type: "tool-call", id, name, argsDisplay: call ? formatToolArgs(call) : "" }, { type: "tool-start", id });
  }

  private settleTool({ id, name, call }: NonNullable<AttemptReplay["open"]>, ok: boolean, output: string): void {
    if (!ok && DENIED.test(output)) {
      this.events.push({ type: "tool-blocked", id, name, reason: output });
      return;
    }
    const fileChanges = ok ? fileChangesFromToolArgs(name, call?.args) : undefined;
    this.events.push({ type: "tool-result", id, ok, summary: output, ...(fileChanges ? { fileChanges } : {}) });
    if (output) this.events.push({ type: "tool-output", id, chunk: `${output}\n`, replace: true });
  }

  notice(text: string): void {
    if (PARTIAL_REPORT.test(text)) return this.assistant(text);
    const event = noticeEvent(text);
    if (event) this.settle(event);
  }

  settle(event: AgentEvent): void {
    if (event.type === "turn-end") {
      const report = event.finalAnswer.trim();
      if (report && report !== this.lastText) this.assistant(event.finalAnswer);
    }
    if (event.type === "turn-end" || event.type === "turn-error" || event.type === "turn-aborted") this.settled = true;
    this.events.push(event);
  }
}

function replayAttempt(attempt: number, logged: readonly LoggedSubagentEvent[], run: SubagentRun, record: SubagentRun | undefined): readonly ReplayedActivity[] {
  const replay = new AttemptReplay();
  const prompt = logged.map(({ kind, text }) => (kind === "notice" ? followupPrompt(text) : undefined)).find(Boolean);
  replay.events.push(prompt
    ? { type: "turn-start", prompt }
    : attemptStarted({ ...run, attempt, recovery: attempt === 1 ? "fresh" : "history" }));
  for (const { kind, text } of logged) replay[kind](text);
  if (!replay.settled && record) replay.settle(attemptSettled(record));
  if (record?.compaction?.attempt === attempt) {
    const { summary, beforeTokens, afterTokens } = record.compaction;
    const compacted: AgentEvent = { type: "compacted", summary, beforeTokens, afterTokens };
    const terminalAt = replay.events.findIndex(event => event.type === "turn-end" || event.type === "turn-error" || event.type === "turn-aborted");
    if (terminalAt >= 0) replay.events.splice(terminalAt, 0, compacted);
    else replay.events.push(compacted);
  }
  const startedAt = record?.startedAt ?? record?.createdAt;
  return replay.events.map((event, index) => ({
    attempt, event, timestamp: index === replay.events.length - 1 && replay.settled ? record?.updatedAt : startedAt,
  }));
}

export function replaySubagentActivity(run: SubagentRun, log: readonly LoggedSubagentEvent[], through: number, lookup: AttemptLookup): readonly ReplayedActivity[] {
  const byAttempt = new Map<number, LoggedSubagentEvent[]>();
  for (let attempt = 1; attempt <= through; attempt += 1) byAttempt.set(attempt, []);
  for (const event of log) byAttempt.get(event.attempt)?.push(event);
  return [...byAttempt].flatMap(([attempt, events]) => replayAttempt(attempt, events, run, lookup(attempt)));
}

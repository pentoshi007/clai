import type { ToolCall } from "../../types.js";
import { sanitizeSubagentText } from "../../store/subagents.js";
import { excerpt } from "./diagnostics.js";
import { SUBAGENT_CALL_LIMITS, type SubagentAssignment, type SubagentPause } from "./types.js";

export const RESEARCH_SLICE_MS = 10 * 60_000;
export const IMPLEMENT_SLICE_MS = 30 * 60_000;

export function toolCallLimit(run: Pick<SubagentAssignment, "mode" | "maxToolCalls">): number {
  const limit = SUBAGENT_CALL_LIMITS[run.mode ?? "research"];
  const requested = run.maxToolCalls ?? limit;
  if (!Number.isSafeInteger(requested) || requested < 1 || requested > limit) throw new Error(`maxToolCalls must be an integer from 1 to ${limit}.`);
  return requested;
}

export class PauseWorker extends Error {
  constructor(readonly reason: SubagentPause["reason"]) {
    super(reason);
  }
}

export class WorkerSlice {
  private readonly startedAt = Date.now();
  private readonly deadline = new AbortController();
  private readonly timer: ReturnType<typeof setTimeout>;
  private readonly duration: number;
  private readonly limit: number;
  private calls = 0;
  private recentCalls: string[] = [];

  constructor(run: SubagentAssignment) {
    this.duration = run.mode === "implement" ? IMPLEMENT_SLICE_MS : RESEARCH_SLICE_MS;
    this.limit = toolCallLimit(run);
    this.timer = setTimeout(() => this.deadline.abort(new PauseWorker("time")), this.duration);
  }

  get signal(): AbortSignal {
    return this.deadline.signal;
  }

  checkTime(): void {
    if (Date.now() - this.startedAt >= this.duration) this.deadline.abort(new PauseWorker("time"));
    this.signal.throwIfAborted();
  }

  noteDispatch(call: ToolCall): void {
    this.checkTime();
    this.calls++;
    const label = sanitizeSubagentText(`${call.name} ${JSON.stringify(call.args)}`);
    this.recentCalls = [...this.recentCalls.slice(-1), excerpt(label, 160)];
  }

  checkAfterTool(): void {
    this.checkTime();
    if (this.calls >= this.limit) throw new PauseWorker("tool_calls");
  }

  pause(reason: SubagentPause["reason"]): SubagentPause {
    return { status: "paused", reason, elapsedMs: Math.max(0, Date.now() - this.startedAt), toolCalls: this.calls, recentCalls: this.recentCalls };
  }

  close(): void {
    clearTimeout(this.timer);
  }
}

import type { ToolCall } from "../../types.js";
import { sanitizeSubagentText } from "../../store/subagents.js";
import { excerpt } from "./diagnostics.js";
import type { ResearchPause } from "./types.js";

export const RESEARCH_SLICE_MS = 10 * 60_000;
const RESEARCH_SLICE_TOOL_CALLS = 150;

export class PauseResearch extends Error {
  constructor(readonly reason: ResearchPause["reason"]) {
    super(reason);
  }
}

export class ResearchSlice {
  private readonly startedAt = Date.now();
  private readonly deadline = new AbortController();
  private readonly timer = setTimeout(() => this.deadline.abort(new PauseResearch("time")), RESEARCH_SLICE_MS);
  private calls = 0;
  private recentCalls: string[] = [];

  get signal(): AbortSignal {
    return this.deadline.signal;
  }

  checkTime(): void {
    if (Date.now() - this.startedAt >= RESEARCH_SLICE_MS) this.deadline.abort(new PauseResearch("time"));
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
    if (this.calls >= RESEARCH_SLICE_TOOL_CALLS) throw new PauseResearch("tool_calls");
  }

  pause(reason: ResearchPause["reason"]): ResearchPause {
    return { status: "paused", reason, elapsedMs: Math.max(0, Date.now() - this.startedAt), toolCalls: this.calls, recentCalls: this.recentCalls };
  }

  close(): void {
    clearTimeout(this.timer);
  }
}

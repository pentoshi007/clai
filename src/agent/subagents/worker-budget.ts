import type { ToolCall } from "../../types.js";
import { sanitizeSubagentText } from "../../store/subagents.js";
import { excerpt } from "./diagnostics.js";
import { HACKER_CALL_LIMITS, isHackerRole } from "./hacker-types.js";
import { MAX_SUBAGENT_RUNTIME_MS, SUBAGENT_CALL_LIMITS, validWorkerRuntime, type SubagentAssignment, type SubagentPause } from "./types.js";

export const WORKER_IDLE_MS = 30 * 60_000;
export const WRAP_UP_CALLS = 3;
export const WRAP_UP_MS = 60_000;

export function callLimitFor(run: Pick<SubagentAssignment, "mode" | "role">): number {
  if (run.role === undefined) return SUBAGENT_CALL_LIMITS[run.mode ?? "research"];
  if (!isHackerRole(run.role)) throw new Error("role must be a hacker subagent role.");
  return HACKER_CALL_LIMITS[run.role];
}

export function workerLimits(run: Pick<SubagentAssignment, "mode" | "maxToolCalls" | "maxRuntimeMs" | "role">) {
  const limit = callLimitFor(run);
  const calls = run.maxToolCalls ?? limit;
  if (!Number.isSafeInteger(calls) || calls < 1 || calls > limit) throw new Error(`maxToolCalls must be an integer from 1 to ${limit}.`);
  if (run.maxRuntimeMs !== undefined && !validWorkerRuntime(run.maxRuntimeMs)) {
    throw new Error(`maxRuntimeMs must be an integer from 1000 to ${MAX_SUBAGENT_RUNTIME_MS}.`);
  }
  return { calls, duration: run.maxRuntimeMs ?? Infinity };
}

export function settlementThreshold(limit: number): { readonly calls: number; readonly remainingMs: number } {
  return { calls: Math.max(1, limit - WRAP_UP_CALLS), remainingMs: WRAP_UP_MS };
}

export class PauseWorker extends Error {
  constructor(readonly reason: SubagentPause["reason"]) {
    super(reason);
  }
}

export class WorkerSlice {
  private readonly startedAt = Date.now();
  private readonly deadline = new AbortController();
  private readonly expiresAt: number;
  private readonly limit: number;
  private idleAt = this.startedAt + WORKER_IDLE_MS;
  private timer?: ReturnType<typeof setTimeout>;
  private calls = 0;
  private wrappingUp = false;
  private recentCalls: string[] = [];
  private readonly requestPause = (): void => this.deadline.abort(new PauseWorker("requested"));

  constructor(run: SubagentAssignment, private readonly pauseSignal?: AbortSignal) {
    const { calls, duration } = workerLimits(run);
    this.limit = calls;
    this.expiresAt = this.startedAt + duration;
    this.arm();
    if (pauseSignal?.aborted) this.requestPause();
    else pauseSignal?.addEventListener("abort", this.requestPause, { once: true });
  }

  get signal(): AbortSignal {
    return this.deadline.signal;
  }

  get remainingCalls(): number {
    return this.limit - this.calls;
  }

  get remainingMs(): number {
    return Math.max(0, Math.min(this.idleAt, this.expiresAt) - Date.now());
  }

  private arm(): void {
    const remaining = Math.min(this.idleAt, this.expiresAt) - Date.now();
    if (remaining <= 0) {
      this.deadline.abort(new PauseWorker(this.expiresAt <= this.idleAt ? "time" : "idle"));
      return;
    }
    this.timer = setTimeout(() => this.arm(), remaining);
  }

  checkTime(): void {
    if (Date.now() >= Math.min(this.idleAt, this.expiresAt)) this.arm();
    this.signal.throwIfAborted();
  }

  readonly progress = (): void => {
    const now = Date.now();
    if (now < this.idleAt) this.idleAt = now + WORKER_IDLE_MS;
  };

  noteDispatch(call: ToolCall): void {
    this.checkTime();
    this.calls++;
    const label = sanitizeSubagentText(`${call.name} ${JSON.stringify(call.args)}`);
    this.recentCalls = [...this.recentCalls.slice(-1), excerpt(label, 160)];
  }

  beginWrapUp(): void {
    this.wrappingUp = true;
  }

  checkAfterTool(progressed: boolean): void {
    this.checkTime();
    if (progressed) this.progress();
    if (!this.wrappingUp && this.calls >= this.limit) throw new PauseWorker("tool_calls");
  }

  pause(reason: SubagentPause["reason"]): SubagentPause {
    return { status: "paused", reason, elapsedMs: Math.max(0, Date.now() - this.startedAt), toolCalls: this.calls, recentCalls: this.recentCalls };
  }

  close(): void {
    clearTimeout(this.timer);
    this.pauseSignal?.removeEventListener("abort", this.requestPause);
  }
}

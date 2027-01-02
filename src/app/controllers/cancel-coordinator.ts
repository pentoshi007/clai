import type { ToolResult } from "../../types.js";

export interface CancelWorkSnapshot {
  readonly turn: boolean;
  readonly compaction: boolean;
  readonly queuedPrompts: number;
  readonly responderJobs: number;
  readonly subagents: number;
  readonly pendingNotifications: number;
  readonly interruptible: boolean;
}

export interface AbortForegroundOutcome {
  readonly turnAborted: boolean;
  readonly interruptibleCancelled: number;
}

export interface CancelAllOutcome {
  readonly ok: boolean;
  readonly turnAborted: boolean;
  readonly compactionAborted: boolean;
  readonly interruptibleCancelled: number;
  readonly sessionResult: ToolResult;
}

export interface CancelCoordinatorSession {
  readonly subagents?: {
    list(): readonly { readonly id: string; readonly status: string }[];
    stop?(id: string): void;
    stopAll?(): number;
  };
  getState(): {
    readonly running: boolean;
    readonly compacting: boolean;
    readonly queued: readonly string[];
    readonly goal?: { readonly phase?: string | undefined } | undefined;
  };
  abort(): void;
  cancelAll(): Promise<ToolResult>;
}

function goalInterruptible(state: ReturnType<CancelCoordinatorSession["getState"]>): boolean {
  const phase = state.goal?.phase;
  return phase === "evaluating" || phase === "retrying";
}

export interface CancelCoordinatorJobs {
  running(sessionId: string): readonly unknown[];
  pendingNotifications(sessionId: string): readonly unknown[];
}

export interface CancelCoordinatorInterruptible {
  hasWork(): boolean;
  cancelAll(): number;
}

export interface CancelCoordinatorDeps {
  readonly session: CancelCoordinatorSession;
  readonly sessionId: () => string;
  readonly jobs: CancelCoordinatorJobs;
  readonly interruptible: CancelCoordinatorInterruptible;
  readonly stoppedNotice?: string | undefined;
}

export class CancelCoordinator {
  constructor(private readonly deps: CancelCoordinatorDeps) {}

  get stoppedNotice(): string {
    return this.deps.stoppedNotice ?? "Main agent stopped · Background work continues";
  }

  snapshot(): CancelWorkSnapshot {
    const state = this.deps.session.getState();
    const sessionId = this.deps.sessionId();
    return {
      turn: state.running,
      compaction: state.compacting,
      queuedPrompts: state.queued.length,
      responderJobs: this.deps.jobs.running(sessionId).length,
      subagents: this.deps.session.subagents?.list().filter((run) => run.status === "running" || run.status === "stopping").length ?? 0,
      pendingNotifications: this.deps.jobs.pendingNotifications(sessionId).length,
      interruptible: this.deps.interruptible.hasWork(),
    };
  }

  hasCancelableWork(): boolean {
    const snap = this.snapshot();
    return (
      snap.turn ||
      snap.compaction ||
      snap.responderJobs > 0 ||
      snap.subagents > 0 ||
      snap.pendingNotifications > 0 ||
      snap.interruptible ||
      goalInterruptible(this.deps.session.getState())
    );
  }

  runningSubagents(): number {
    return this.deps.session.subagents?.list().filter((run) => run.status === "running").length ?? 0;
  }

  stopSubagents(): number {
    const manager = this.deps.session.subagents;
    if (manager?.stopAll) return manager.stopAll();
    if (!manager?.stop) return 0;
    const running = manager.list().filter((run) => run.status === "running");
    for (const run of running) manager.stop(run.id);
    return running.length;
  }

  hasForegroundWork(): boolean {
    const state = this.deps.session.getState();
    return state.running || state.compacting || goalInterruptible(state) || this.deps.interruptible.hasWork();
  }

  abortForeground(): AbortForegroundOutcome {
    const state = this.deps.session.getState();
    const turnAborted = state.running;
    const interruptibleCancelled = this.deps.interruptible.cancelAll();
    if (turnAborted || state.compacting || goalInterruptible(state)) this.deps.session.abort();
    return { turnAborted, interruptibleCancelled };
  }

  async cancelAll(): Promise<CancelAllOutcome> {
    const state = this.deps.session.getState();
    const turnAborted = state.running;
    const compactionAborted = state.compacting;
    const interruptibleCancelled = this.deps.interruptible.cancelAll();
    const sessionResult = await this.deps.session.cancelAll();
    return {
      ok: sessionResult.ok,
      turnAborted,
      compactionAborted,
      interruptibleCancelled,
      sessionResult,
    };
  }
}

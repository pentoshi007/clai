import type { SubagentManager } from "../../agent/subagents/manager.js";

interface SessionSubagentsDeps {
  readonly sessionId: () => string;
  readonly isBusy: () => boolean;
  readonly hasQueuedWork: () => boolean;
  readonly continueQueue: () => Promise<void>;
  readonly runTurn: (prompt: string) => Promise<{ readonly status: "completed" | "aborted" | "error" }>;
  readonly notifyState: () => void;
  readonly hackerOrchestration?: (() => boolean) | undefined;
}

const DEV_WAKE_PROMPT = "Subagent results or messages arrived while the model was idle. Review the delivered evidence and any integrated or held changes, answer messages that need a reply, resolve remaining dependencies, and report the outcome. Do not repeat completed work or stop healthy children.";

function hackerWakePrompt(manager: SubagentManager): string {
  const summary = manager.orchestrationSummary();
  const pending = manager.pendingResults().length;
  const mail = manager.pendingMail().length;
  const capacity = summary ? summary.liveChildren + summary.freeSlots : manager.capacity;
  const parts = [
    "Hacker orchestration wake: child results or messages arrived while the model was idle.",
    summary ? `phase=${summary.phase} · active_review=${summary.activeReviewKey ? 1 : 0} · queued=${summary.queuedReviews} · live=${summary.liveChildren}/${capacity} · free_slots=${summary.freeSlots} · pending_partitions=${summary.pendingPartitions}` : undefined,
    pending ? `Review the next queued report (${pending} pending) with subagent.read, merge canonical files, and release it with subagent.reviewDone or subagent.send.` : undefined,
    summary && summary.freeSlots > 0 && summary.pendingPartitions > 0
      ? `A worker slot is free and ${summary.pendingPartitions} partition(s) are queued: dispatch the next disjoint partition with subagent.start in the same turn.`
      : undefined,
    mail ? "Answer messages that need a reply." : undefined,
    "Do not repeat completed work, prefer delegating new target probing to subagents when appropriate, and do not stop healthy children.",
  ].filter((part): part is string => Boolean(part));
  return parts.join(" ");
}

const undelivered = (manager: SubagentManager): readonly string[] => [
  ...manager.pendingResults().map((run) => `${run.id}:${run.attempt}`),
  ...manager.pendingMail().map(({ message }) => message.id),
];

export class SessionSubagents {
  private manager: SubagentManager | undefined;
  private unsubscribe: (() => void) | undefined;
  private active = false;
  private disposed = false;
  private generation = 0;
  private wakeRequested = false;
  private wakeDrain: Promise<void> | undefined;

  constructor(private readonly deps: SessionSubagentsDeps) {}

  get pendingDelivery(): Promise<void> | undefined {
    return this.active ? this.wakeDrain : undefined;
  }

  get pendingWake(): boolean {
    return this.active && !this.disposed && this.wakeRequested && Boolean(this.manager?.enabled);
  }

  bind(manager: SubagentManager): void {
    this.deactivate();
    this.unsubscribe?.();
    this.manager = manager;
    this.deps.notifyState();
    this.unsubscribe = this.disposed
      ? undefined
      : manager.subscribe(() => {
          this.deps.notifyState();
          this.scheduleWake();
        });
  }

  activate(): void {
    if (this.disposed) return;
    this.active = true;
    this.scheduleWake();
  }

  deactivate(): void {
    this.active = false;
    this.generation += 1;
    this.wakeRequested = false;
  }

  scheduleWake(): void {
    if (!this.active || this.disposed || !this.manager?.enabled) return;
    this.wakeRequested = true;
    if (this.deps.isBusy() || this.wakeDrain) return;
    const generation = this.generation;
    const drain = Promise.resolve()
      .then(() => this.drainOne(generation))
      .catch(() => {
        if (generation === this.generation) this.wakeRequested = false;
      })
      .finally(() => {
        if (this.wakeDrain !== drain) return;
        this.wakeDrain = undefined;
        if (this.wakeRequested && !this.deps.isBusy()) this.scheduleWake();
      });
    this.wakeDrain = drain;
  }

  private async drainOne(generation: number): Promise<void> {
    const manager = this.manager;
    if (generation !== this.generation || !this.active || !manager?.enabled) return;
    if (this.deps.isBusy()) return;
    this.wakeRequested = false;
    if (manager.parentSessionId !== this.deps.sessionId() || !undelivered(manager).length) return;
    if (this.deps.hasQueuedWork()) {
      await this.deps.continueQueue();
      return;
    }
    await this.runWakeTurn(manager, generation);
  }

  private async runWakeTurn(manager: SubagentManager, generation: number): Promise<void> {
    const pending = new Set(undelivered(manager));
    const prompt = this.deps.hackerOrchestration?.() ? hackerWakePrompt(manager) : DEV_WAKE_PROMPT;
    const result = await this.deps.runTurn(prompt);
    if (generation !== this.generation) return;
    this.wakeRequested = result.status === "completed" && undelivered(manager).some((key) => !pending.has(key));
  }

  dispose(): void {
    this.deactivate();
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.manager = undefined;
  }
}

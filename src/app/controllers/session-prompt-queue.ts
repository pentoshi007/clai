import type { FollowUpMode } from "../follow-up-mode.js";
import type { SteerBatch, SteerEntry, SteerInbox } from "../../agent/turn/steering.js";
import type { PersistedQueuedPrompt } from "../ports/persistence-port.js";
import type { TurnResult } from "./turn-controller.js";
import {
  queueContinuationDecision,
  type ContinuationDecision,
} from "./turn-continuation.js";

export interface TurnDisplayOptions {
  displayPrompt?: string | null | undefined;
  internal?: boolean | undefined;
}

export interface QueuedPromptOptions extends TurnDisplayOptions {
  readonly delivery?: FollowUpMode;
}

type SteerScope = Set<() => void>;
type SteerInboxHandle = SteerInbox & { dispose(): void };

export type CompactionOutcome = "completed" | "failed" | "aborted";

interface SessionPromptQueueDeps {
  readonly isRunning: () => boolean;
  readonly isCompacting?: (() => boolean) | undefined;
  readonly abort: (reason?: string) => void;
  readonly notifyState: () => void;
  readonly notice: (text: string) => void;
  readonly runTurn: (
    prompt: string,
    options?: TurnDisplayOptions & { readonly onSubmitted?: () => void; readonly historyPrompts?: readonly string[] },
  ) => Promise<TurnResult>;
  readonly load?: (() => readonly PersistedQueuedPrompt[]) | undefined;
  readonly save?: ((prompts: readonly PersistedQueuedPrompt[]) => void) | undefined;
  readonly lastTurnResult?: (() => TurnResult | undefined) | undefined;
}

interface PromptEntry {
  readonly id: number;
  text: string;
  readonly options?: TurnDisplayOptions | undefined;
  readonly preserveOnCancel: boolean;
  steer?: SteerScope | undefined;
  requiresSetup?: boolean;
}

function queuedTurn(entries: readonly PromptEntry[]) {
  const first = entries[0]!;
  if (entries.length === 1) return { prompt: first.text, options: first.options };
  const prompt = entries.map(entry => entry.text).join("\n\n");
  const historyPrompts = entries.flatMap(({ text, options }) => {
    const label = options?.displayPrompt;
    return label === null || label === "" ? [] : [label ?? text];
  });
  return { prompt, options: { displayPrompt: historyPrompts.join("\n\n") || null, historyPrompts } };
}

function toSteerEntry(entry: PromptEntry): SteerEntry {
  return {
    id: entry.id,
    text: entry.text,
    ...(entry.options?.displayPrompt !== undefined
      ? { displayPrompt: entry.options.displayPrompt }
      : {}),
  };
}

function pausedQueueNotice(decision: ContinuationDecision): string {
  const reason = decision.reason ?? "the turn did not succeed";
  return `queued prompts paused because ${reason}. Send or edit them when ready.`;
}

export class SessionPromptQueue {
  private readonly items: PromptEntry[] = [];
  private readonly reserved = new Set<PromptEntry>();
  private readonly queuedDuringCompaction = new Set<number>();
  private steering: SteerScope | undefined;
  private priorityId: number | undefined;
  private nextId = 0;
  private activeDrain: Promise<TurnResult[]> | undefined;
  private inFlight: readonly PromptEntry[] | undefined;
  private editing: PromptEntry | undefined;
  private generation = 0;

  constructor(private readonly deps: SessionPromptQueueDeps) {}

  private isCompacting(): boolean {
    return this.deps.isCompacting?.() === true;
  }

  private isBusy(): boolean {
    return this.deps.isRunning() || this.isCompacting();
  }

  private isSettlingBlocked(): boolean {
    return Boolean(this.activeDrain || this.inFlight || this.isBusy());
  }

  rebind(): void {
    this.detach();
    for (const entry of this.deps.load?.() ?? []) {
      this.items.push({ id: entry.id, text: entry.text, preserveOnCancel: true,
        ...(entry.displayPrompt !== undefined ? { options: { displayPrompt: entry.displayPrompt } } : {}),
      });
      this.nextId = Math.max(this.nextId, entry.id);
    }
  }

  detach(): void {
    this.steering?.clear();
    this.steering = undefined;
    this.reserved.clear();
    this.queuedDuringCompaction.clear();
    this.generation += 1;
    this.items.length = 0;
    this.inFlight = undefined;
    this.editing = undefined;
    this.priorityId = undefined;
    this.activeDrain = undefined;
  }

  private changed(): void {
    const priority = this.items.find((entry) => entry.id === this.priorityId);
    const waiting = priority ? [priority, ...this.items.filter((entry) => entry !== priority)] : this.items;
    const pending = [...(this.inFlight ?? []), this.editing, ...waiting];
    const records = pending.flatMap((entry): PersistedQueuedPrompt[] => {
      if (!entry?.preserveOnCancel || entry.options?.internal) return [];
      return [{ id: entry.id, text: entry.text,
        ...(entry.options?.displayPrompt !== undefined ? { displayPrompt: entry.options.displayPrompt } : {}),
      }];
    });
    this.deps.save?.(records);
    this.deps.notifyState();
  }

  private editableAt(index: number): PromptEntry | undefined {
    const entry = this.items[index];
    return entry && !this.reserved.has(entry) ? entry : undefined;
  }

  snapshot(): readonly string[] {
    return this.items.map((entry) => entry.text);
  }

  hasPending(): boolean {
    return this.items.length > 0;
  }

  clear(): void {
    this.detach();
    this.changed();
  }

  enqueue(prompt: string, options?: QueuedPromptOptions): void {
    const steer = options?.delivery === "steer" && !options.internal && this.deps.isRunning() ? this.steering : undefined;
    const entry = this.editedEntry(prompt, options, steer) ?? this.createEntry(prompt, options, true, steer);
    if (!entry) return;
    this.items.push(entry);
    if (this.isCompacting() && !this.deps.isRunning()) this.queuedDuringCompaction.add(entry.id);
    this.changed();
    steer?.forEach((notify) => notify());
  }

  beginSteering(onAccepted: (entry: SteerEntry) => void): SteerInboxHandle {
    const scope: SteerScope = new Set();
    this.steering?.clear();
    this.steering = scope;
    this.reserved.clear();
    const eligible = (entry: PromptEntry): boolean => entry.steer === scope && !this.reserved.has(entry);
    const ready = () => this.steering === scope && !this.items.some(entry => entry.steer === scope && entry.requiresSetup);
    return {
      pending: () => ready() && this.items.some(eligible),
      claim: () => ready() && !this.reserved.size ? this.claimSteers(scope, this.items.filter(eligible), onAccepted) : undefined,
      subscribe: (listener) => {
        if (this.steering === scope) scope.add(listener);
        return () => { scope.delete(listener); };
      },
      dispose: () => {
        scope.clear();
        if (this.steering !== scope) return;
        this.steering = undefined;
        this.reserved.clear();
        this.deps.notifyState();
      },
    };
  }

  private claimSteers(scope: SteerScope, entries: PromptEntry[], onAccepted: (entry: SteerEntry) => void): SteerBatch | undefined {
    if (!entries.length) return undefined;
    for (const entry of entries) this.reserved.add(entry);
    this.deps.notifyState();
    let open = true;
    const finish = (submitted: boolean): void => {
      if (scope !== this.steering || !open) return;
      open = false;
      this.reserved.clear();
      if (!submitted) { this.deps.notifyState(); return; }
      for (const entry of entries) this.removeEntry(entry);
      this.changed();
      for (const entry of entries) onAccepted(toSteerEntry(entry));
    };
    return {
      entries: entries.map(toSteerEntry),
      settle: () => finish(true),
      release: () => finish(false),
      keepQueued: (id) => {
        const entry = entries.find(candidate => candidate.id === id);
        if (!entry || !open || scope !== this.steering) return;
        entry.requiresSetup = true;
        finish(false);
      },
    };
  }

  private removeEntry(entry: PromptEntry): void {
    this.items.splice(this.items.indexOf(entry), 1);
    if (entry.id === this.priorityId) this.priorityId = undefined;
  }

  remove(index: number): void {
    const entry = this.editableAt(index);
    if (!entry) return;
    this.removeEntry(entry);
    this.changed();
    if (entry.requiresSetup) entry.steer?.forEach(notify => notify());
  }

  take(index: number): string | undefined {
    const entry = this.editableAt(index);
    if (!entry) return undefined;
    this.removeEntry(entry);
    if (this.editing) this.items.unshift(this.editing);
    this.editing = entry;
    this.changed();
    if (entry.requiresSetup) entry.steer?.forEach(notify => notify());
    return entry.text;
  }

  edit(index: number, text: string): void {
    const entry = this.editableAt(index);
    if (!entry) return;
    if (!text.trim()) { this.remove(index); return; }
    this.items[index] = { ...entry, text, requiresSetup: false, options: entry.options?.internal ? entry.options : undefined };
    this.changed();
    if (entry.steer === this.steering) entry.steer?.forEach(notify => notify());
  }

  reorder(fromIndex: number, toIndex: number): void {
    const from = this.editableAt(fromIndex);
    const to = this.editableAt(toIndex);
    if (!from || !to || from === to) return;
    const destination = this.items.indexOf(to);
    this.items.splice(this.items.indexOf(from), 1);
    this.items.splice(destination, 0, from);
    this.changed();
  }

  sendNow(index: number): void {
    const entry = this.editableAt(index);
    if (!entry) return;
    if (this.deps.isRunning()) {
      this.priorityId = entry.id;
      this.changed();
      this.deps.abort("steer");
      return;
    }
    if (this.isCompacting()) {
      this.priorityId = entry.id;
      this.changed();
      this.deps.notice("compaction in progress — prompt queued to run as soon as it finishes");
      return;
    }
    void this.submitEntries([entry]).catch((error) => this.deps.notice(error instanceof Error ? error.message : "could not submit queued prompt"));
  }

  enqueuePriority(prompt: string, displayPrompt?: string | undefined): void {
    const options =
      { internal: true, ...(displayPrompt !== undefined ? { displayPrompt } : {}) };
    const entry = this.createEntry(prompt, options, false);
    if (!entry) return;
    this.items.unshift(entry);
    this.priorityId = entry.id;
    this.changed();
  }

  async continue(): Promise<void> {
    await this.drain();
  }

  settle(result: TurnResult): void {
    if (this.isSettlingBlocked()) return;
    if (this.priorityId !== undefined || queueContinuationDecision(result).proceed) {
      void this.drain();
    }
  }

  private pauseAfterCompaction(outcome: Exclude<CompactionOutcome, "completed">, hadPrompts: boolean): void {
    const hadPriority = this.priorityId !== undefined;
    if (outcome === "aborted") this.preservePendingPriority();
    if (!hadPrompts && !hadPriority) return;
    const reason = outcome === "aborted" ? "compaction was cancelled" : "compaction failed";
    this.deps.notice(pausedQueueNotice({ proceed: false, reason }));
  }

  settleCompaction(outcome: CompactionOutcome): void {
    if (this.isSettlingBlocked()) return;
    const hadCompactionPrompts = this.items.some((entry) => this.queuedDuringCompaction.has(entry.id));
    const allFromCompaction = this.items.every((entry) => this.queuedDuringCompaction.has(entry.id));
    this.queuedDuringCompaction.clear();
    if (this.items.length === 0) return;
    if (outcome !== "completed") {
      this.pauseAfterCompaction(outcome, hadCompactionPrompts);
      return;
    }
    const gate = this.continuationGate();
    if (allFromCompaction || this.priorityId !== undefined || gate.proceed) {
      void this.drain(allFromCompaction);
      return;
    }
    if (hadCompactionPrompts) this.deps.notice(pausedQueueNotice(gate));
  }

  preservePendingPriority(): void {
    const priorityId = this.priorityId;
    if (priorityId === undefined) return;
    this.priorityId = undefined;
    const index = this.items.findIndex((entry) => entry.id === priorityId);
    if (index >= 0 && !this.items[index]!.preserveOnCancel) {
      this.items.splice(index, 1);
    }
    this.changed();
  }

  private continuationGate(): ContinuationDecision {
    const last = this.deps.lastTurnResult?.();
    return last ? queueContinuationDecision(last) : { proceed: true };
  }

  async submit(
    prompt: string,
    options?: TurnDisplayOptions,
  ): Promise<TurnResult> {
    if (this.deps.isRunning()) {
      throw new Error("a turn is already running; enqueue() while busy");
    }
    if (this.isCompacting()) {
      throw new Error("compaction is in progress; enqueue() while busy");
    }
    const edited = this.editedEntry(prompt, options, undefined);
    return edited ? this.submitEntries([edited]) : this.deps.runTurn(prompt, options);
  }

  async drain(bypassGate = false): Promise<TurnResult[]> {
    if (this.activeDrain) return this.activeDrain;
    if (this.isBusy()) return [];
    const drain = this.drainPending(bypassGate);
    this.activeDrain = drain;
    try {
      return await drain;
    } finally {
      if (this.activeDrain === drain) this.activeDrain = undefined;
    }
  }

  private nextDrainBatch(bypassGate: boolean): PromptEntry[] | undefined {
    const priority = this.takePriorityEntry();
    if (priority) return [priority];
    if (!this.items.length) return;
    const gate = this.continuationGate();
    if (!bypassGate && !gate.proceed) {
      this.deps.notice(pausedQueueNotice(gate));
      return;
    }
    const internal = this.items.findIndex(entry => entry.options?.internal);
    if (internal < 0) return this.items.slice();
    return this.items.slice(0, Math.max(1, internal));
  }

  private async drainPending(bypassGate = false): Promise<TurnResult[]> {
    const results: TurnResult[] = [];
    const generation = this.generation;
    let allowBypass = bypassGate;
    while (generation === this.generation && !this.isBusy()) {
      const batch = this.nextDrainBatch(allowBypass);
      allowBypass = false;
      if (!batch) break;

      const result = await this.submitEntries(batch);
      results.push(result);
      if (generation !== this.generation) break;
      if (this.items.includes(batch[0]!)) {
        this.deps.notice("queued prompts paused because the model request was not submitted. Send or edit them when ready.");
        break;
      }
      const decision = queueContinuationDecision(result);
      if (!decision.proceed && this.priorityId === undefined) {
        if (this.items.length > 0) this.deps.notice(pausedQueueNotice(decision));
        break;
      }
    }
    return results;
  }

  private takePriorityEntry(): PromptEntry | undefined {
    const priorityId = this.priorityId;
    if (priorityId === undefined) return undefined;
    this.priorityId = undefined;
    const index = this.items.findIndex((entry) => entry.id === priorityId);
    if (index < 0) return undefined;
    return this.items[index];
  }

  private async submitEntries(entries: readonly PromptEntry[]): Promise<TurnResult> {
    const { prompt, options } = queuedTurn(entries);
    const index = this.items.indexOf(entries[0]!);
    if (index >= 0) this.items.splice(index, entries.length);
    this.inFlight = entries;
    this.changed();
    const onSubmitted = (): void => {
      if (this.inFlight !== entries) return;
      this.inFlight = undefined;
      this.changed();
    };
    try {
      return await this.deps.runTurn(prompt, { ...options, onSubmitted });
    } finally {
      if (this.inFlight === entries) {
        this.inFlight = undefined;
        this.items.unshift(...entries);
        this.changed();
      }
    }
  }

  private editedEntry(
    prompt: string,
    options: TurnDisplayOptions | undefined,
    steer: SteerScope | undefined,
  ): PromptEntry | undefined {
    if (!this.editing || options?.internal || !prompt.trim()) return undefined;
    const entry: PromptEntry = { ...this.editing, text: prompt.trim(), options, steer, requiresSetup: false };
    this.editing = undefined;
    return entry;
  }

  private createEntry(
    prompt: string,
    options: TurnDisplayOptions | undefined,
    preserveOnCancel: boolean,
    steer?: SteerScope | undefined,
  ): PromptEntry | undefined {
    const text = prompt.trim();
    if (!text) return undefined;
    this.nextId += 1;
    return {
      id: this.nextId,
      text,
      ...(options ? { options: { ...options } } : {}),
      preserveOnCancel,
      steer,
    };
  }
}

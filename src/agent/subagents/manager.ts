import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { relative, sep } from "node:path";
import { isValidSubagentParentId, restoreSubagentRun, sanitizeSubagentRun, sanitizeSubagentText, SUBAGENT_LIMITS } from "../../store/subagents.js";
import { subagentReportStatus } from "./report.js";
import { acknowledgedDelivery, PAUSE_DECISION } from "./handoff.js";
import { rejectsSavedHistory, settlementNotice, workerSettlement } from "./settlement.js";
import { resolveSubagentModelChain, subagentModelChainBlocked, type SubagentModelRoute } from "./model-chain.js";
import { DEFAULT_IDENTITY, type Identity } from "../../identity.js";
import type { ReasoningPreference } from "../../types.js";
import type { SubagentActivity, SubagentPause, SubagentAssignment, SubagentCheckpoint, SubagentEvent, SubagentFollowup, SubagentIntegration, SubagentMessage, SubagentMessageDraft, SubagentRun, SubagentSibling, SubagentStore, SubagentToolAuthorizer, SubagentWorker, SubagentWorkspace } from "./types.js";
import type { AgentEvent } from "../events.js";
import type { OperationUsageSnapshot } from "../../llm/operation-usage.js";
import { attemptSettled, attemptStarted, followupNotice } from "./lifecycle-events.js";
import { drainMessages, enqueueMessage, MAILBOX_LIMITS, messageToMain, messageToSubagent } from "./mailbox.js";
import { scopeContains, scopesOverlap, scopeWithin } from "./scope.js";
import { awaitsPauseDecision, isLiveSubagentRun, readySubagentRun, subagentAwaitsIntegration } from "./attention.js";
import { workerLimits } from "./worker-budget.js";
import { DEFAULT_SUBAGENT_CAPACITY, MAX_SUBAGENT_CAPACITY } from "./types.js";
import { isSubagentContextLimit } from "./context-limit.js";
import { excerpt, TOOL_ACTIVITY_CHARS, TOOL_ACTIVITY_LIMIT } from "./diagnostics.js";
import {
  integrateSubagentWorkspace,
  prepareSubagentWorkspace,
  removeSubagentWorkspace,
  sweepSubagentWorktrees,
  workspaceAvailable,
} from "./workspace.js";

export interface SubagentWorkspaceOps {
  readonly prepare: typeof prepareSubagentWorkspace;
  readonly integrate: typeof integrateSubagentWorkspace;
  readonly remove: typeof removeSubagentWorkspace;
  readonly available: typeof workspaceAvailable;
  readonly sweep?: typeof sweepSubagentWorktrees | undefined;
}

const DEFAULT_WORKSPACE_OPS: SubagentWorkspaceOps = {
  prepare: prepareSubagentWorkspace,
  integrate: integrateSubagentWorkspace,
  remove: removeSubagentWorkspace,
  available: workspaceAvailable,
  sweep: sweepSubagentWorktrees,
};

const FINAL_INTEGRATIONS: ReadonlySet<SubagentIntegration["status"]> = new Set(["applied", "none", "discarded", "direct"]);
const modeOf = (run: Pick<SubagentAssignment, "mode">): "research" | "implement" => run.mode ?? "research";

type Child = {
  run: SubagentRun;
  assignment: SubagentAssignment;
  liveSequence?: number | undefined;
  controller?: AbortController | undefined;
  pauser?: AbortController | undefined;
  held?: boolean | undefined;
  sent?: number | undefined;
  routeChange?: SubagentModelRoute | undefined;
  compactionRequested?: boolean | undefined;
  integrating?: boolean;
  persistenceTimer?: ReturnType<typeof setTimeout> | undefined;
  checkpoint?: SubagentCheckpoint | undefined;
  activity: SubagentEvent[];
  liveActivity?: SubagentEvent | undefined;
  touched?: Set<string> | undefined;
};
type Waiter = { check: () => void; reject: (error: Error) => void };
type StopSource = "main" | "user";
export type SubagentActivityListener = (activity: SubagentActivity) => void;
export interface SubagentMail {
  readonly run: SubagentRun;
  readonly message: SubagentMessage;
}

const STOP_REASON: Readonly<Record<StopSource, string>> = { main: "Stopped by parent", user: "Stopped by user" };
const abortReason = (signal: AbortSignal): string => signal.reason instanceof Error ? signal.reason.message : STOP_REASON.main;
const settledPauseRequest = (run: { readonly pause?: SubagentPause | undefined }): boolean => run.pause?.reason === "requested";
const terminal = (status: SubagentRun["status"]): boolean => status !== "running" && status !== "stopping";
const UNDELIVERED_REASON_CHARS = 400;
const defaultWorker: SubagentWorker = async (input) => (await import("./worker.js")).runSubagent(input);
const inFlight = new Map<AbortController, string>();

function resumableCheckpoint(saved: SubagentCheckpoint | undefined, identity: Identity, followup: SubagentFollowup | undefined): SubagentCheckpoint | undefined {
  if (!saved || (saved.identity && saved.identity !== identity)) return undefined;
  const reusableReport = saved.route && !saved.pending && saved.messages[0]?.role === "system" && saved.messages.at(-1)?.role === "assistant";
  if (saved.finished && !reusableReport) return undefined;
  return followup ? { ...saved, pendingFollowup: followup } : saved;
}
const fingerprint = (parentSessionId: string, assignment: SubagentAssignment): string => createHash("sha256").update(JSON.stringify([parentSessionId, assignment.prompt, assignment.context ?? "", assignment.cwd, assignment.provider, assignment.model, modeOf(assignment), assignment.scope ?? []])).digest("hex");

export class SubagentManager {
  private active = false;
  private disposed = false;
  private limit = DEFAULT_SUBAGENT_CAPACITY;
  private canImplement = true;
  private readonly children = new Map<string, Child>();
  private readonly live = new Set<Child>();
  private readonly idleCheckpoints = new Set<Child>();
  private readonly listeners = new Set<() => void>();
  private readonly observers = new Set<SubagentActivityListener>();
  private readonly snapshots = new WeakMap<SubagentRun, SubagentRun>();
  private readonly waiters = new Set<Waiter>();
  private readonly results = new Map<string, SubagentRun>();
  private readonly settledAttempts = new Map<string, SubagentRun>();
  private newestCreatedAt = 0;
  private readonly workerContext = new AsyncLocalStorage<boolean>();
  private notificationTimer?: ReturnType<typeof setTimeout> | undefined;
  private readonly worker: SubagentWorker;
  private readonly identity: (() => Identity | undefined) | undefined;
  private readonly store: SubagentStore | undefined;
  private readonly onOperationUsage: ((snapshot: OperationUsageSnapshot, subagentId: string) => void) | undefined;
  private readonly authorize: SubagentToolAuthorizer | undefined;
  private readonly workspaces: SubagentWorkspaceOps;
  private integrationQueue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly parentSessionId: string,
    options: {
      worker?: SubagentWorker;
      store?: SubagentStore;
      onOperationUsage?: (snapshot: OperationUsageSnapshot, subagentId: string) => void;
      authorize?: SubagentToolAuthorizer;
      workspaces?: SubagentWorkspaceOps;
      identity?: () => Identity | undefined;
    } = {},
  ) {
    if (!isValidSubagentParentId(parentSessionId)) throw new Error("Invalid parent session ID");
    this.worker = options.worker ?? defaultWorker;
    this.identity = options.identity;
    this.store = options.store;
    this.onOperationUsage = options.onOperationUsage;
    this.authorize = options.authorize;
    this.workspaces = options.workspaces ?? DEFAULT_WORKSPACE_OPS;
    if (this.store) {
      try {
        const current = this.store.load(parentSessionId);
        const latest = new Map(current.map(run => [run.id, run.attempt]));
        const archived = this.store.loadAttempts?.(parentSessionId) ?? [];
        for (const value of archived) {
          if (latest.get(value.id) !== value.attempt) this.restoreAttempt(value, false);
        }
        for (const value of [...current].sort((left, right) => left.createdAt - right.createdAt)) this.restoreAttempt(value, true);
      } catch {
      }
    }
    this.reclaimWorkspaces();
  }

  private restoreAttempt(value: SubagentRun, current: boolean): void {
    try {
      const run = restoreSubagentRun(value, this.parentSessionId);
      if (!run) return;
      const key = `${run.id}:${run.attempt}`;
      if (current) {
        this.children.set(run.id, { run, assignment: this.assignment(run), activity: [] });
        this.newestCreatedAt = Math.max(this.newestCreatedAt, run.createdAt);
      }
      this.settledAttempts.set(key, run);
      if (!run.resultAcknowledged) this.results.set(key, run);
      else this.results.delete(key);
    } catch {
    }
  }

  private reclaimWorkspaces(): void {
    const keep = new Set<string>();
    for (const child of this.children.values()) {
      const workspace = child.run.workspace;
      if (!workspace || workspace.isolation !== "worktree") continue;
      if (child.run.integration && FINAL_INTEGRATIONS.has(child.run.integration.status)) void this.workspaces.remove(workspace).catch(() => undefined);
      else keep.add(workspace.checkout);
    }
    void this.workspaces.sweep?.(keep).catch(() => undefined);
  }

  get enabled(): boolean {
    return this.active && !this.disposed;
  }

  setEnabled(enabled: boolean): void {
    if (this.disposed) throw new Error("Subagent manager is disposed");
    if (this.active === enabled) return;
    this.active = enabled;
    if (!enabled) {
      for (const child of this.children.values()) {
        if (child.controller) this.stop(child.run.id);
      }
    }
    this.notify(true);
  }

  get capacity(): number {
    return this.limit;
  }

  setCapacity(limit: number): void {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SUBAGENT_CAPACITY) {
      throw new Error(`Choose a worker limit from 1 to ${MAX_SUBAGENT_CAPACITY}.`);
    }
    this.limit = limit;
    this.trimCheckpoints();
    this.notify(true);
  }

  setImplementationAllowed(allowed: boolean): void {
    this.canImplement = allowed;
    if (allowed) return;
    for (const child of this.live) {
      if (child.controller && child.run.mode === "implement") this.stop(child.run.id);
    }
  }

  private assignment(value: SubagentAssignment): SubagentAssignment {
    const mode = modeOf(value);
    if (mode !== "research" && mode !== "implement") throw new Error("mode must be research or implement");
    const scope = value.scope;
    if (mode === "implement" && (!Array.isArray(scope) || !scope.length || scope.length > 32 ||
        scope.some((entry) => typeof entry !== "string" || !entry.trim() || entry.length > 4096))) {
      throw new Error("Implementation subagents require a scope of 1 to 32 owned paths");
    }
    if (mode === "research" && scope !== undefined) throw new Error("scope applies only to implementation subagents");
    for (const [name, maximum] of [["title", SUBAGENT_LIMITS.title], ["prompt", SUBAGENT_LIMITS.prompt], ["context", SUBAGENT_LIMITS.context], ["cwd", 4096], ["provider", 128], ["model", 256]] as const) {
      const text = value[name];
      if (name === "context" && (text === undefined || text === "")) continue;
      if (typeof text !== "string" || (name !== "context" && !sanitizeSubagentText(text).trim()) || text.length > maximum) throw new Error(`${name} must be a non-empty string of at most ${maximum} characters`);
    }
    workerLimits(value);
    return Object.freeze({
      title: value.title, prompt: value.prompt, context: value.context, cwd: value.cwd, provider: value.provider, model: value.model,
      ...(value.maxToolCalls !== undefined ? { maxToolCalls: value.maxToolCalls } : {}),
      ...(value.maxRuntimeMs !== undefined ? { maxRuntimeMs: value.maxRuntimeMs } : {}),
      ...(mode === "implement" ? { mode, scope: Object.freeze([...scope!]) } : {}),
    });
  }

  private assertAvailable(): void {
    if (!this.enabled) throw new Error("Subagent orchestration is disabled");
    if (this.workerContext.getStore()) throw new Error("Recursive subagent launches are forbidden");
  }

  private assertUnique(assignment: SubagentAssignment): void {
    if ([...inFlight.values()].includes(fingerprint(this.parentSessionId, assignment))) throw new Error("Duplicate active subagent assignment");
  }

  private retainCheckpoint(child: Child, error: unknown): void {
    if (!child.checkpoint) return;
    if (rejectsSavedHistory(error)) return this.dropCheckpoint(child);
    this.idleCheckpoints.add(child);
    this.trimCheckpoints();
  }

  private trimCheckpoints(): void {
    const max = Math.min(DEFAULT_SUBAGENT_CAPACITY, this.limit);
    while (this.idleCheckpoints.size > max) this.evictCheckpoint();
  }

  private evictCheckpoint(): void {
    const oldest = this.idleCheckpoints.values().next().value!;
    this.idleCheckpoints.delete(oldest);
    this.dropCheckpoint(oldest);
  }

  private dropCheckpoint(child: Child): void {
    child.checkpoint = undefined;
    const run = child.run;
    const recovery = run.events.length || run.lastKnownSummary ? "history" : "fresh";
    child.run = this.snapshot({ ...run, recovery });
    const key = `${run.id}:${run.attempt}`;
    this.settledAttempts.set(key, child.run);
    if (this.results.has(key)) this.results.set(key, child.run);
  }

  get hasActiveWriters(): boolean {
    for (const child of this.live) if (child.run.mode === "implement") return true;
    return false;
  }

  private assertCapacity(additional: number): void {
    if (this.live.size + additional <= this.limit) return;
    throw new Error(`Concurrent subagent limit: ${this.limit}. Wait for capacity instead of retrying.`);
  }

  private holdsScope(child: Child): boolean {
    return child.run.mode === "implement" && (Boolean(child.controller) || subagentAwaitsIntegration(child.run));
  }

  private assertScopeAvailable(assignment: SubagentAssignment, self?: string): void {
    if (modeOf(assignment) !== "implement") return;
    this.assertImplementationAllowed();
    for (const other of this.children.values()) {
      if (other.run.id === self || !this.holdsScope(other)) continue;
      const overlap = scopesOverlap(assignment.scope!, other.run.scope ?? []);
      if (!overlap) continue;
      throw new Error(other.controller
        ? `Scope overlaps running subagent "${other.run.title}" (${other.run.id}) at ${overlap}. Give each implementation child a disjoint scope.`
        : `Scope overlaps subagent "${other.run.title}" (${other.run.id}) whose changes await integration at ${overlap}. Apply or discard them with subagent.integrate first.`);
    }
  }

  ownerOf(path: string, includeDescendants = false): SubagentRun | undefined {
    for (const child of this.live) {
      if (child.run.mode !== "implement") continue;
      const scope = child.run.scope ?? [];
      if (scopeContains(scope, path) || (includeDescendants && scopesOverlap(scope, [path], true))) return this.snapshot(child.run);
    }
    return undefined;
  }

  private siblings(self: string): readonly SubagentSibling[] {
    return [...this.live]
      .filter((child) => child.run.id !== self)
      .map((child) => ({ id: child.run.id, title: child.run.title, mode: modeOf(child.run), scope: child.run.scope ?? [] }));
  }

  private assertLaunchModels(): void {
    if (subagentModelChainBlocked()) {
      throw new Error("All configured subagent models are disabled; enable one in /orchestrator models or reset the chain");
    }
  }

  private startAssigned(assignment: SubagentAssignment): SubagentRun {
    this.assertLaunchModels();
    const now = Date.now();
    this.newestCreatedAt = Math.max(now, this.newestCreatedAt + 1);
    const child: Child = { assignment, activity: [], run: { ...assignment, id: randomUUID(), parentSessionId: this.parentSessionId, attempt: 1, status: "running", recovery: "fresh", createdAt: this.newestCreatedAt, startedAt: now, updatedAt: now, events: [] } };
    this.children.set(child.run.id, child);
    this.launch(child);
    return this.snapshot(child.run);
  }

  start(value: SubagentAssignment): SubagentRun {
    this.assertAvailable();
    const assignment = this.assignment(value);
    this.assertUnique(assignment);
    this.assertCapacity(1);
    this.assertScopeAvailable(assignment);
    return this.startAssigned(assignment);
  }

  private snapshot(run: SubagentRun): SubagentRun {
    const cached = this.snapshots.get(run);
    if (cached) return cached;
    const snapshot = sanitizeSubagentRun(run);
    this.snapshots.set(run, snapshot);
    this.snapshots.set(snapshot, snapshot);
    return snapshot;
  }

  list(): readonly SubagentRun[] {
    return Object.freeze([...this.children.values()].map((child) => this.snapshot(child.run)));
  }

  has(id: string): boolean {
    return this.children.has(id);
  }

  get(id: string, attempt?: number): SubagentRun | undefined {
    const child = this.children.get(id);
    if (attempt !== undefined && child?.run.attempt !== attempt) return this.settledAttempts.get(`${id}:${attempt}`);
    return child ? this.snapshot(child.run) : undefined;
  }

  pendingResults(): readonly SubagentRun[] {
    return Object.freeze([...this.results.values()]);
  }

  settledResults(): readonly SubagentRun[] {
    return Object.freeze([...this.settledAttempts.values()]);
  }

  activityPath(id: string): string | undefined {
    return this.children.has(id) ? this.store?.activityPath?.(this.parentSessionId, id) : undefined;
  }

  acknowledgeResult(id: string, attempt: number, offset?: number, length?: number): void {
    const key = `${id}:${attempt}`;
    const previous = this.settledAttempts.get(key);
    if (!previous || !terminal(previous.status)) return;
    const receipt = acknowledgedDelivery(previous, offset, length);
    if (!receipt) return;
    const run = this.snapshot({ ...previous, ...receipt });
    this.settledAttempts.set(key, run);
    if (run.resultAcknowledged) this.results.delete(key);
    else this.results.set(key, run);
    const child = this.children.get(id);
    if (child?.run.attempt === attempt && terminal(child.run.status)) {
      child.run = run;
      this.changed(child, true);
    } else {
      this.store?.saveAttempt?.(run);
    }
  }

  requeueResult(id: string, attempt: number): void {
    const key = `${id}:${attempt}`;
    const previous = this.settledAttempts.get(key);
    if (!previous) return;
    if (previous.pause && (previous.status !== "paused" || previous.pause.reason === "requested" || this.children.get(id)?.run.attempt !== attempt)) return;
    const run = this.snapshot({ ...previous, resultAcknowledged: false, deliveredReportChars: 0 });
    this.settledAttempts.set(key, run);
    this.results.set(key, run);
    const child = this.children.get(id);
    if (child?.run.attempt === attempt) {
      child.run = run;
      this.changed(child, true);
    } else this.store?.saveAttempt?.(run);
  }

  private child(id: string, attempt?: number): Child {
    const child = this.children.get(id);
    if (!child) throw new Error("Unknown child ID in this session");
    if (attempt !== undefined && child.run.attempt !== attempt) throw new Error(`Stale attempt ${attempt}; current attempt is ${child.run.attempt}.`);
    return child;
  }

  setContextLimit(id: string, limit: number | undefined): SubagentRun {
    const child = this.child(id);
    if (limit !== undefined && !isSubagentContextLimit(limit)) throw new Error("Context limit is below the minimum");
    if (child.run.contextLimitTokens === limit) return this.snapshot(child.run);
    const { contextLimitTokens: _previous, ...rest } = child.run;
    child.run = this.snapshot({ ...rest, ...(limit === undefined ? {} : { contextLimitTokens: limit }), updatedAt: Date.now() });
    this.changed(child, true);
    return child.run;
  }

  chooseRoute(id: string, { provider, model }: SubagentModelRoute): SubagentRun {
    const child = this.child(id);
    const chosenRoute = { provider, model };
    if (child.controller) child.routeChange = chosenRoute;
    return this.configure(child, { chosenRoute, activeProvider: provider, activeModel: model });
  }

  chooseThinking(id: string, chosenThinking: ReasoningPreference): SubagentRun {
    return this.configure(this.child(id), { chosenThinking });
  }

  requestCompaction(id: string): SubagentRun {
    const child = this.child(id);
    child.compactionRequested = true;
    return this.snapshot(child.run);
  }

  private configure(child: Child, choices: Partial<SubagentRun>): SubagentRun {
    child.run = this.snapshot({ ...child.run, ...choices });
    this.changed(child, true);
    return child.run;
  }

  send(id: string, draft: SubagentMessageDraft): SubagentRun {
    this.assertAvailable();
    const child = this.child(id);
    const inbox = enqueueMessage(child.run.inbox, messageToSubagent(draft));
    if (!child.controller && !child.integrating) return this.begin(child, { inbox });
    child.held = false;
    child.run = { ...child.run, inbox, updatedAt: Date.now() };
    this.changed(child, true);
    return this.snapshot(child.run);
  }

  withdraw(id: string, messageId: string): SubagentMessage | undefined {
    const child = this.children.get(id);
    const message = child?.run.inbox?.find((candidate) => candidate.id === messageId);
    if (!child || !message) return undefined;
    const inbox = child.run.inbox!.filter((candidate) => candidate !== message);
    child.run = { ...child.run, inbox: inbox.length ? Object.freeze(inbox) : undefined, updatedAt: Date.now() };
    this.changed(child, true);
    return message;
  }

  pendingMail(): readonly SubagentMail[] {
    return [...this.children.values()].flatMap((child) => {
      const outbox = child.run.outbox ?? [];
      return outbox.length ? outbox.map((message) => ({ run: this.snapshot(child.run), message })) : [];
    });
  }

  acknowledgeMail(id: string, messageId: string): void {
    const child = this.children.get(id);
    const outbox = child?.run.outbox?.filter((message) => message.id !== messageId);
    if (!child || !outbox || outbox.length === child.run.outbox!.length) return;
    child.run = { ...child.run, outbox: outbox.length ? Object.freeze(outbox) : undefined };
    this.changed(child, true);
  }

  pause(id: string, attempt?: number): SubagentRun {
    const child = this.child(id, attempt);
    if (child.run.status === "paused") return this.snapshot(child.run);
    if (!child.controller || child.run.status !== "running" || child.integrating || child.checkpoint?.finished) {
      throw new Error("Only a running attempt can be paused.");
    }
    child.held = true;
    child.pauser?.abort();
    return this.snapshot(child.run);
  }

  stop(id: string, attempt?: number, by: StopSource = "main"): void {
    const child = this.child(id, attempt);
    const reason = STOP_REASON[by];
    if (child.run.status === "paused") {
      const key = `${id}:${child.run.attempt}`;
      child.run = this.snapshot({ ...child.run, status: "stopped", updatedAt: Date.now(), inbox: undefined, resultAcknowledged: true, deliveredReportChars: 0, error: reason });
      this.settledAttempts.set(key, child.run);
      this.results.delete(key);
      this.changed(child, true);
      return;
    }
    if (!child.controller || child.run.status !== "running" || child.integrating) return;
    child.run = { ...child.run, status: "stopping", updatedAt: Date.now(), inbox: undefined, report: undefined, error: reason };
    child.controller.abort(new Error(reason));
    this.changed(child, true);
  }

  restart(id: string, value?: SubagentFollowup, options: { attempt?: number | undefined; fresh?: boolean } = {}): SubagentRun {
    this.assertAvailable();
    const child = this.child(id, options.attempt);
    const followup = this.followup(value);
    if (options.fresh && followup) throw new Error("A fresh restart cannot include a follow-up.");
    return this.begin(child, { followup, fresh: Boolean(options.fresh), inbox: options.fresh ? undefined : child.run.inbox });
  }

  private begin(child: Child, request: { followup?: SubagentFollowup | undefined; fresh?: boolean; inbox?: readonly SubagentMessage[] | undefined }): SubagentRun {
    if (child.controller || child.integrating) throw new Error("Wait for the previous attempt and any integration to settle before restarting");
    const { fresh = false, inbox = [] } = request;
    const drained = request.followup?.prompt ? undefined : drainMessages(inbox);
    const followup = drained ? { ...request.followup, ...drained.followup } : request.followup;
    if (awaitsPauseDecision(child.run) && !followup?.prompt) throw new Error(PAUSE_DECISION);
    this.assertUnique(child.assignment);
    this.assertCapacity(1);
    this.assertScopeAvailable(child.assignment, child.run.id);
    if (!child.run.chosenRoute) this.assertLaunchModels();
    const workspace = this.restartWorkspace(child.run, fresh);
    return this.startNextAttempt(child, workspace, fresh, followup, drained?.unread ?? inbox);
  }

  private deliverInbox(child: Child): void {
    if (this.disposed || (child.held && child.run.status === "paused") || !child.run.inbox?.length || !this.enabled || this.children.get(child.run.id) !== child) return;
    try {
      this.begin(child, { inbox: child.run.inbox });
    } catch (error) {
      this.reportUndelivered(child, error);
    }
  }

  private reportUndelivered(child: Child, error: unknown): void {
    if ((child.run.outbox?.length ?? 0) >= MAILBOX_LIMITS.unread) return;
    const reason = excerpt(sanitizeSubagentText(error instanceof Error ? error.message : String(error)), UNDELIVERED_REASON_CHARS);
    this.postToMain(child, `Not delivered: a queued message could not start a new attempt. ${reason} Send it again with subagent.send once resolved.`);
  }

  private postToMain(child: Child, text: string): void {
    child.run = { ...child.run, outbox: enqueueMessage(child.run.outbox, messageToMain(text)), updatedAt: Date.now() };
    this.checkWaiters();
    this.changed(child, true);
  }

  private archiveAttempt(run: SubagentRun): SubagentRun {
    const key = `${run.id}:${run.attempt}`;
    const previous = this.snapshot(run.status === "paused" ? { ...run, resultAcknowledged: true, deliveredReportChars: 0 } : run);
    this.store?.saveAttempt?.(previous);
    this.settledAttempts.set(key, previous);
    if (run.status === "paused") this.results.delete(key);
    return previous;
  }

  private startNextAttempt(child: Child, workspace: SubagentWorkspace | undefined, fresh: boolean, followup: SubagentFollowup | undefined, unread: readonly SubagentMessage[]): SubagentRun {
    const previous = this.archiveAttempt(child.run);
    const sameWorkspace = workspace?.checkout === previous.workspace?.checkout && workspace?.base === previous.workspace?.base;
    child.checkpoint = fresh || !sameWorkspace ? undefined : resumableCheckpoint(child.checkpoint, this.identity?.() ?? DEFAULT_IDENTITY, followup);
    child.touched = undefined;
    const now = Date.now();
    const history = fresh ? { events: [], followup: undefined, lastKnownSummary: undefined }
      : { events: this.restartEvents(previous, now, followup), followup: this.nextFollowup(previous, followup), lastKnownSummary: previous.lastKnownSummary };
    const recovery = child.checkpoint ? "exact" : history.events.length ? "history" : "fresh";
    child.run = { ...previous, ...child.assignment, ...history, attempt: previous.attempt + 1, status: "running", recovery, workspace, pause: undefined,
      startedAt: now, updatedAt: now, toolActivity: [], report: undefined, integration: undefined, error: undefined, inbox: unread.length ? unread : undefined,
      resultAcknowledged: false, deliveredReportChars: 0, contextTokens: child.checkpoint ? previous.contextTokens : undefined, activeProvider: undefined, activeModel: undefined };
    this.recordFollowup(child, followup, now);
    this.launch(child, followup);
    return this.snapshot(child.run);
  }

  private recordFollowup(child: Child, followup: SubagentFollowup | undefined, timestamp: number): void {
    if (!followup?.prompt || !this.store?.appendActivity) return;
    child.activity.push({ sequence: child.run.events.at(-1)?.sequence ?? 1, kind: "notice", timestamp, text: followupNotice(child.run.attempt, followup) });
  }

  private restartWorkspace(run: SubagentRun, fresh: boolean): SubagentWorkspace | undefined {
    const workspace = run.workspace;
    if (workspace?.isolation !== "worktree") return workspace;
    if (run.integration && FINAL_INTEGRATIONS.has(run.integration.status)) return undefined;
    if (fresh) throw new Error("Apply or discard the retained worktree before a fresh restart.");
    return workspace;
  }

  private restartEvents(run: SubagentRun, timestamp: number, followup?: SubagentFollowup): readonly SubagentEvent[] {
    const sequence = (run.events.at(-1)?.sequence ?? 0) + 1;
    const summary = `Attempt ${run.attempt}: ${run.status}\n${excerpt(run.report ?? run.error ?? "No report", 1024)}`;
    const events = [...run.events, { kind: "notice" as const, text: summary, timestamp, sequence }];
    if (run.toolActivity?.length && !run.events.some((event) => event.kind === "tool")) {
      events.push({ kind: "notice", text: `Prior tool excerpts:\n${run.toolActivity.slice(-4).join("\n")}`, timestamp, sequence: events.at(-1)!.sequence + 1 });
    }
    if (followup) events.push({ kind: "notice", text: excerpt(followupNotice(run.attempt + 1, followup), 1200), timestamp, sequence: events.at(-1)!.sequence + 1 });
    return this.boundEvents(events);
  }

  private nextFollowup(run: SubagentRun, followup?: SubagentFollowup): SubagentFollowup | undefined {
    if (!followup) return run.followup;
    return Object.freeze(followup.prompt ? followup : { ...run.followup, ...followup });
  }

  private followup(value?: SubagentFollowup): SubagentFollowup | undefined {
    if (value === undefined) return undefined;
    const result: { prompt?: string; context?: string } = {};
    for (const name of ["prompt", "context"] as const) {
      const text = value[name];
      if (text === undefined) continue;
      const clean = typeof text === "string" ? sanitizeSubagentText(text) : "";
      if (!clean.trim() || text.length > SUBAGENT_LIMITS[name]) throw new Error(`${name} must be a non-empty string of at most ${SUBAGENT_LIMITS[name]} characters`);
      result[name] = clean;
    }
    return Object.keys(result).length ? Object.freeze({ ...result, ...(value.from ? { from: value.from } : {}) }) : undefined;
  }

  private boundEvents(events: readonly SubagentEvent[]): readonly SubagentEvent[] {
    const retained = events.slice(-SUBAGENT_LIMITS.events);
    let total = retained.reduce((sum, event) => sum + event.text.length, 0);
    while (total > SUBAGENT_LIMITS.chars && retained.length > 1) total -= retained.shift()!.text.length;
    if (total <= SUBAGENT_LIMITS.chars) return retained;
    return [{ ...retained[0]!, text: retained[0]!.text.slice(0, SUBAGENT_LIMITS.chars) }];
  }

  private isCurrent(child: Child, controller: AbortController): boolean {
    return !this.disposed && this.children.get(child.run.id) === child && child.controller === controller && !controller.signal.aborted;
  }

  private workerHooks(child: Child, controller: AbortController): Pick<Parameters<SubagentWorker>[0], "emit" | "observe" | "takeMessages" | "takeRoute" | "takeCompaction" | "chosenThinking" | "sendToMain" | "noteRoute" | "noteContextTokens" | "saveSummary" | "saveCheckpoint"> {
    return {
      observe: (event) => { if (this.isCurrent(child, controller)) this.publish(child, event); },
      chosenThinking: () => child.run.chosenThinking,
      takeRoute: () => {
        const route = this.isCurrent(child, controller) ? child.routeChange : undefined;
        if (route) child.routeChange = undefined;
        return route;
      },
      takeCompaction: () => {
        const requested = this.isCurrent(child, controller) && child.compactionRequested === true;
        if (requested) child.compactionRequested = false;
        return requested;
      },
      takeMessages: () => {
        const messages = this.isCurrent(child, controller) ? child.run.inbox ?? [] : [];
        if (!messages.length) return messages;
        const { text: prompt, context, from } = messages.at(-1)!;
        const followup = Object.freeze({ prompt, ...(context ? { context } : {}), ...(from === "user" ? { from } : {}) });
        child.run = { ...child.run, inbox: undefined, followup };
        this.changed(child);
        return messages;
      },
      sendToMain: (text) => {
        if (!this.isCurrent(child, controller)) return;
        if ((child.sent ?? 0) >= MAILBOX_LIMITS.sentPerAttempt) throw new Error("Message limit reached for this attempt. Put the rest in your report.");
        this.postToMain(child, text);
        child.sent = (child.sent ?? 0) + 1;
      },
      emit: (event) => {
        if (!this.isCurrent(child, controller)) return;
        if (!["assistant", "tool", "notice"].includes(event.kind) || typeof event.text !== "string") throw new Error("Invalid subagent event");
        if (event.live !== undefined && !["delta", "commit", "drop"].includes(event.live)) throw new Error("Invalid subagent event");
        if (event.live === "delta" && event.kind !== "assistant") throw new Error("Invalid subagent event");
        const events = this.boundEvents(this.applyEvent(child, event));
        const toolActivity = event.kind === "tool" ? this.retainToolActivity(child.run, event.text) : child.run.toolActivity;
        child.run = { ...child.run, updatedAt: Date.now(), events, toolActivity };
        this.changed(child);
      },
      noteRoute: (route) => {
        if (!this.isCurrent(child, controller)) return;
        if (child.run.activeProvider === route.provider && child.run.activeModel === route.model) return;
        child.run = this.snapshot({ ...child.run, activeProvider: route.provider, activeModel: route.model, updatedAt: Date.now() });
        this.changed(child, true);
      },
      noteContextTokens: (tokens) => {
        if (!this.isCurrent(child, controller) || child.run.contextTokens === tokens) return;
        child.run = { ...child.run, contextTokens: tokens };
        this.changed(child);
      },
      saveSummary: (report) => {
        if (!this.isCurrent(child, controller)) return;
        const status = subagentReportStatus(report, modeOf(child.run));
        if (!status) throw new Error("Worker returned an invalid summary");
        child.run = this.snapshot({ ...child.run, lastKnownSummary: { attempt: child.run.attempt, status, report } });
        this.changed(child, true);
      },
      saveCheckpoint: (checkpoint) => {
        if (!this.isCurrent(child, controller)) return;
        child.checkpoint = this.worker === defaultWorker ? checkpoint : structuredClone(checkpoint);
        if (child.run.recovery === "exact") return;
        child.run = { ...child.run, recovery: "exact" };
        this.changed(child);
      },
    };
  }

  private launch(child: Child, followup?: SubagentFollowup): void {
    const controller = new AbortController();
    const pauser = new AbortController();
    child.liveSequence = undefined;
    child.liveActivity = undefined;
    child.controller = controller;
    child.pauser = pauser;
    child.held = false;
    child.sent = 0;
    child.routeChange = undefined;
    this.idleCheckpoints.delete(child);
    this.live.add(child);
    const id = child.run.id;
    const modelChain = resolveSubagentModelChain();
    const hooks = this.workerHooks(child, controller);
    const implement = modeOf(child.run) === "implement";
    inFlight.set(controller, fingerprint(this.parentSessionId, child.assignment));
    this.publish(child, attemptStarted(child.run, followup));
    this.changed(child, true);
    void Promise.resolve().then(async () => {
      controller.signal.throwIfAborted();
      const workspace = implement ? await this.ensureWorkspace(child, controller, hooks.emit) : undefined;
      controller.signal.throwIfAborted();
      return this.workerContext.run(true, () => this.worker({
        ...hooks, run: this.snapshot(child.run), identity: this.identity?.(), signal: controller.signal, followup, modelChain,
        contextLimitTokens: () => child.run.contextLimitTokens,
        pause: pauser.signal,
        ...(workspace ? { workspace, authorize: this.authorize, siblings: () => this.siblings(id),
          recordMutation: (path: string) => { if (child.controller === controller) (child.touched ??= new Set()).add(path); },
        } : {}),
        recordOperationUsage: (snapshot) => { if (!this.disposed) this.onOperationUsage?.(snapshot, id); },
        checkpoint: this.worker === defaultWorker ? child.checkpoint : structuredClone(child.checkpoint),
      }));
    }).then(
      async (outcome) => this.settle(child, controller, outcome, undefined, implement ? await this.finishWorkspace(child, controller, outcome) : undefined),
      async (error: unknown) => this.settle(child, controller, undefined, error, implement ? await this.finishWorkspace(child, controller) : undefined),
    );
  }

  private retainToolActivity(run: SubagentRun, output: string): readonly string[] {
    const clean = excerpt(sanitizeSubagentText(output), TOOL_ACTIVITY_CHARS);
    return [...(run.toolActivity ?? []), clean].slice(-TOOL_ACTIVITY_LIMIT);
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = this.integrationQueue.then(task, task);
    this.integrationQueue = next.catch(() => undefined);
    return next;
  }

  private async ensureWorkspace(child: Child, controller: AbortController, emit: Parameters<SubagentWorker>[0]["emit"]): Promise<SubagentWorkspace> {
    const existing = child.run.workspace;
    if (existing && await this.workspaces.available(existing)) return existing;
    const workspace = await this.workspaces.prepare({ id: child.run.id, cwd: child.run.cwd, signal: controller.signal });
    const current = this.isCurrent(child, controller);
    const contained = scopeWithin(child.run.scope ?? [], workspace.source);
    if (!current || !contained) {
      if (workspace.isolation === "worktree") await this.workspaces.remove(workspace).catch(() => undefined);
      controller.signal.throwIfAborted();
      throw new Error(contained ? "Subagent workspace preparation was superseded" : `Scope must stay inside the project root ${workspace.source}`);
    }
    child.checkpoint = undefined;
    const recovery = child.run.recovery === "exact" ? "history" : child.run.recovery;
    child.run = this.snapshot({ ...child.run, recovery, workspace, updatedAt: Date.now() });
    this.changed(child, true);
    emit({ kind: "notice", text: workspace.isolation === "worktree"
      ? `Isolated worktree ready at ${workspace.checkout}; changes merge back into ${workspace.source} when the assignment completes.`
      : `Working directly in ${workspace.source} (not a git repository); scope ownership prevents overlapping edits.` });
    return workspace;
  }

  private async finishWorkspace(child: Child, controller: AbortController, report?: string | SubagentPause): Promise<SubagentIntegration | undefined> {
    const workspace = child.run.workspace;
    if (!workspace) return undefined;
    if (workspace.isolation === "shared") {
      return Object.freeze({ status: "direct", files: Object.freeze([...(child.touched ?? [])].sort().map((path) => ({
        path: relative(workspace.source, path).split(sep).join("/") || path, change: "modified" as const,
      }))) });
    }
    const completed = typeof report === "string" && subagentReportStatus(report, "implement") === "completed";
    return this.serialize(async () => {
      if (this.children.get(child.run.id) !== child) return undefined;
      const apply = completed && this.isCurrent(child, controller);
      child.integrating = apply;
      try {
        const integration = await this.workspaces.integrate(workspace, { label: `subagent:${child.run.title}`, scope: child.run.scope, hold: !apply });
        await this.cleanupIntegratedWorkspace(workspace, integration);
        return integration;
      } catch (error) {
        return Object.freeze({ status: "failed" as const, files: Object.freeze([]),
          detail: sanitizeSubagentText(error instanceof Error ? error.message : String(error)).slice(0, 1024) });
      }
    });
  }

  private async cleanupIntegratedWorkspace(workspace: SubagentWorkspace, integration: SubagentIntegration): Promise<void> {
    if (integration.status === "applied" || integration.status === "none") await this.workspaces.remove(workspace).catch(() => undefined);
  }

  private assertImplementationAllowed(): void {
    if (!this.canImplement) throw new Error("Switch to agent mode to direct or integrate implementation work.");
  }

  async integrate(id: string, action: "apply" | "discard", attempt?: number): Promise<SubagentRun> {
    if (this.disposed) throw new Error("Subagent manager is disposed");
    this.assertImplementationAllowed();
    const child = this.child(id, attempt);
    if (child.controller || child.integrating) throw new Error("Wait for the subagent and any integration to settle before integrating its changes");
    const workspace = child.run.workspace;
    if (!workspace || workspace.isolation !== "worktree") throw new Error("This subagent has no isolated changes to integrate");
    const previous = child.run.integration;
    if (previous && FINAL_INTEGRATIONS.has(previous.status)) throw new Error(`Its changes were already ${previous.status}`);
    const run = child.run;
    child.integrating = true;
    this.live.add(child);
    try {
      return await this.serialize(async () => {
        if (this.disposed || this.children.get(id) !== child) throw new Error("Subagent changed before integration");
        this.assertImplementationAllowed();
        const integration = await this.resolveWorkspace(workspace, run, action);
        if (this.children.get(id) !== child) throw new Error("Subagent changed while integrating");
        child.run = this.snapshot({ ...child.run, integration, updatedAt: Date.now() });
        const key = `${id}:${run.attempt}`;
        this.settledAttempts.set(key, child.run);
        if (this.results.has(key)) this.results.set(key, child.run);
        this.changed(child, true);
        return child.run;
      });
    } finally {
      child.integrating = false;
      this.live.delete(child);
      this.deliverInbox(child);
    }
  }

  private async resolveWorkspace(workspace: SubagentWorkspace, run: SubagentRun, action: "apply" | "discard"): Promise<SubagentIntegration> {
    if (action === "discard") {
      await this.workspaces.remove(workspace);
      return Object.freeze({ status: "discarded", files: run.integration?.files ?? [] });
    }
    const result = await this.workspaces.integrate(workspace, { label: `subagent:${run.title}`, scope: run.scope, force: true });
    await this.cleanupIntegratedWorkspace(workspace, result);
    return result;
  }

  private settle(child: Child, controller: AbortController, outcome?: string | SubagentPause, error?: unknown, integration?: SubagentIntegration): void {
    inFlight.delete(controller);
    if (child.controller !== controller) return;
    this.live.delete(child);
    child.controller = undefined;
    child.integrating = false;
    if (this.children.get(child.run.id) !== child) return;
    this.settleLive(child);
    try {
      const settled = controller.signal.aborted ? { status: "stopped" as const, error: abortReason(controller.signal) } : workerSettlement(child.run, outcome, error);
      child.run = this.snapshot({ ...child.run, ...settled, integration, updatedAt: Date.now(), resultAcknowledged: settledPauseRequest(settled), deliveredReportChars: 0 });
    } catch (failure) {
      child.run = this.snapshot({
        ...child.run, updatedAt: Date.now(), status: "error", report: undefined,
        error: failure instanceof Error ? failure.message : "Worker report could not be retained",
      });
    }
    if (!this.disposed) {
      this.retainCheckpoint(child, error);
      if (this.store?.appendActivity) child.activity.push({ sequence: (child.run.events.at(-1)?.sequence ?? 0) + 1, kind: "notice", timestamp: Date.now(), text: settlementNotice(child.run) });
      this.settledAttempts.set(`${child.run.id}:${child.run.attempt}`, this.snapshot(child.run));
      if (!settledPauseRequest(child.run)) this.results.set(`${child.run.id}:${child.run.attempt}`, this.snapshot(child.run));
      this.publish(child, attemptSettled(child.run));
      this.checkWaiters();
      this.changed(child, true);
      this.deliverInbox(child);
    }
  }

  async wait(id: string, timeoutMs?: number, signal?: AbortSignal): Promise<SubagentRun> {
    return (await this.waitFor([id], timeoutMs, signal))!;
  }

  async waitAny(ids?: readonly string[], timeoutMs?: number, signal?: AbortSignal): Promise<SubagentRun | undefined> {
    this.assertWait(timeoutMs, signal);
    if (!ids && this.results.size) return this.results.values().next().value;
    return this.waitFor(ids ?? [...this.live].filter(child => child.controller).map(child => child.run.id), timeoutMs, signal);
  }

  private assertWait(timeoutMs?: number, signal?: AbortSignal): void {
    if (this.disposed) throw new Error("Subagent manager is disposed");
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647)) throw new Error("Wait timeout must be an integer between 0 and 2147483647 milliseconds");
    signal?.throwIfAborted();
  }

  private async waitFor(ids: readonly string[], timeoutMs?: number, signal?: AbortSignal): Promise<SubagentRun | undefined> {
    this.assertWait(timeoutMs, signal);
    const lookup = (): SubagentRun[] => ids.flatMap((id) => this.get(id) ?? []);
    const runs = lookup();
    if (runs.length !== ids.length) throw new Error("Unknown child ID in this session");
    const ready = readySubagentRun(runs);
    if (ready || timeoutMs === 0 || !runs.length) return ready ?? runs[0];
    return new Promise((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        this.waiters.delete(waiter);
      };
      const fail = (error: Error): void => { cleanup(); reject(error); };
      const finish = (): void => {
        const current = lookup();
        cleanup();
        if (current.length !== ids.length) reject(new Error("Subagent record was removed"));
        else resolve(readySubagentRun(current) ?? current.find(isLiveSubagentRun) ?? current[0]);
      };
      const abort = (): void => { cleanup(); reject(signal?.reason ?? new DOMException("Aborted", "AbortError")); };
      const waiter: Waiter = { reject: fail, check: () => {
        const current = lookup();
        if (current.length !== ids.length || readySubagentRun(current)) finish();
      } };
      const timer = timeoutMs === undefined ? undefined : setTimeout(finish, timeoutMs);
      this.waiters.add(waiter);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
    });
  }

  observe(listener: SubagentActivityListener): () => void {
    if (this.disposed) return () => undefined;
    this.observers.add(listener);
    return () => { this.observers.delete(listener); };
  }

  private publish(child: Child, event: AgentEvent): void {
    const activity: SubagentActivity = { id: child.run.id, attempt: child.run.attempt, event };
    for (const observer of this.observers) {
      try { observer(activity); } catch { }
    }
  }

  subscribe(listener: () => void): () => void {
    if (this.disposed) return () => undefined;
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private checkWaiters(): void {
    for (const waiter of [...this.waiters]) waiter.check();
  }

  private notify(immediate = false): void {
    if (this.disposed) return;
    if (immediate) {
      clearTimeout(this.notificationTimer);
      this.notificationTimer = undefined;
      for (const listener of this.listeners) {
        try { listener(); } catch { }
      }
    } else if (!this.notificationTimer) {
      this.notificationTimer = setTimeout(() => this.notify(true), 100);
      this.notificationTimer.unref();
    }
  }

  private changed(child: Child, immediate = false): void {
    if (immediate) this.flush(child);
    else if (this.store && !child.persistenceTimer) {
      child.persistenceTimer = setTimeout(() => this.flush(child), 400);
      child.persistenceTimer.unref();
    }
    this.notify(immediate);
  }

  private flush(child: Child): void {
    clearTimeout(child.persistenceTimer);
    child.persistenceTimer = undefined;
    if (!this.store) return;
    try {
      if (child.activity.length && this.store.appendActivity) {
        this.store.appendActivity(this.snapshot(child.run), child.activity);
        child.activity = [];
      }
      this.store.save(this.snapshot(child.run));
    } catch (error) {
      const text = `History save failed: ${sanitizeSubagentText(error instanceof Error ? error.message : String(error)).slice(0, 1024)}`;
      if (child.run.events.at(-1)?.text !== text) child.run = { ...child.run, events: this.boundEvents([...child.run.events, { kind: "notice", text, timestamp: Date.now(), sequence: (child.run.events.at(-1)?.sequence ?? 0) + 1 }]) };
      this.notify();
    }
  }

  private settleLive(child: Child): void {
    if (this.store?.appendActivity && child.liveActivity) child.activity.push(child.liveActivity);
    child.liveActivity = undefined;
    child.liveSequence = undefined;
  }

  private applyEvent(child: Child, event: Parameters<Parameters<SubagentWorker>[0]["emit"]>[0]): SubagentEvent[] {
    const events = [...child.run.events];
    const timestamp = Date.now();
    const liveIndex = child.liveSequence === undefined ? -1 : events.findIndex((entry) => entry.sequence === child.liveSequence);
    if (event.live === "drop") {
      if (liveIndex >= 0) events.splice(liveIndex, 1);
      child.liveSequence = undefined;
      child.liveActivity = undefined;
      return events;
    }
    const text = event.text.slice(0, SUBAGENT_LIMITS.chars);
    const sequence = liveIndex >= 0 && event.live ? child.liveSequence! : (events.at(-1)?.sequence ?? 0) + 1;
    const entry: SubagentEvent = { sequence, kind: event.kind, text, timestamp };
    if (liveIndex >= 0 && event.live) events[liveIndex] = entry;
    else events.push(entry);
    if (event.live === "delta") {
      child.liveSequence = sequence;
      child.liveActivity = { ...entry, text: event.text };
      return events;
    }
    if (event.live === "commit") {
      child.liveSequence = undefined;
      child.liveActivity = undefined;
    }
    if (this.store?.appendActivity) child.activity.push({ ...entry, text: event.text });
    return events;
  }

  dispose(): void {
    if (this.disposed) return;
    this.active = false;
    for (const child of this.children.values()) {
      if (child.controller) this.stop(child.run.id);
      this.settleLive(child);
      if (child.persistenceTimer || child.activity.length) this.flush(child);
    }
    this.disposed = true;
    this.idleCheckpoints.clear();
    for (const child of this.children.values()) child.checkpoint = undefined;
    clearTimeout(this.notificationTimer);
    this.listeners.clear();
    this.observers.clear();
    this.results.clear();
    this.settledAttempts.clear();
    for (const waiter of [...this.waiters]) waiter.reject(new Error("Subagent manager is disposed"));
  }

  purge(): void {
    for (const child of this.children.values()) {
      if (child.run.workspace?.isolation === "worktree") void this.workspaces.remove(child.run.workspace).catch(() => undefined);
      child.controller?.abort(new Error("Subagent history purged"));
      child.checkpoint = undefined;
      clearTimeout(child.persistenceTimer);
    }
    this.children.clear();
    this.live.clear();
    this.idleCheckpoints.clear();
    this.results.clear();
    this.settledAttempts.clear();
    this.checkWaiters();
    this.store?.remove(this.parentSessionId);
    this.notify(true);
  }
}

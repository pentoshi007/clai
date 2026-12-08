import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { relative, sep } from "node:path";
import { isValidSubagentParentId, restoreSubagentRun, sanitizeSubagentRun, sanitizeSubagentText, SUBAGENT_LIMITS } from "../../store/subagents.js";
import { subagentReportStatus } from "./report.js";
import { resolveSubagentModelChain, subagentModelChainBlocked } from "./model-chain.js";
import type { SubagentAssignment, SubagentCheckpoint, SubagentEvent, SubagentFollowup, SubagentIntegration, SubagentRun, SubagentSibling, SubagentStore, SubagentToolAuthorizer, SubagentWorker, SubagentWorkspace } from "./types.js";
import type { OperationUsageSnapshot } from "../../llm/operation-usage.js";
import { scopeContains, scopesOverlap, scopeWithin } from "./scope.js";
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
const PENDING_INTEGRATIONS: ReadonlySet<SubagentIntegration["status"]> = new Set(["held", "conflict"]);
const modeOf = (run: Pick<SubagentAssignment, "mode">): "research" | "implement" => run.mode ?? "research";

type Child = {
  run: SubagentRun;
  assignment: SubagentAssignment;
  liveSequence?: number | undefined;
  controller?: AbortController | undefined;
  integrating?: boolean;
  persistenceTimer?: ReturnType<typeof setTimeout> | undefined;
  checkpoint?: SubagentCheckpoint | undefined;
  activity: SubagentEvent[];
  liveActivity?: SubagentEvent | undefined;
  touched?: Set<string> | undefined;
};
type Waiter = { check: () => void; reject: (error: Error) => void };
const terminal = (status: SubagentRun["status"]): boolean => status !== "running" && status !== "stopping";
const defaultWorker: SubagentWorker = async (input) => (await import("./worker.js")).runSubagent(input);
const inFlight = new Map<AbortController, string>();
const fingerprint = (parentSessionId: string, assignment: SubagentAssignment): string => createHash("sha256").update(JSON.stringify([parentSessionId, assignment.prompt, assignment.context ?? "", assignment.cwd, assignment.provider, assignment.model, modeOf(assignment), assignment.scope ?? []])).digest("hex");

export class SubagentManager {
  private active = false;
  private disposed = false;
  private readonly children = new Map<string, Child>();
  private readonly listeners = new Set<() => void>();
  private readonly snapshots = new WeakMap<SubagentRun, SubagentRun>();
  private readonly waiters = new Set<Waiter>();
  private readonly results = new Map<string, SubagentRun>();
  private readonly settledAttempts = new Map<string, SubagentRun>();
  private readonly workerContext = new AsyncLocalStorage<boolean>();
  private notificationTimer?: ReturnType<typeof setTimeout> | undefined;
  private readonly worker: SubagentWorker;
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
    } = {},
  ) {
    if (!isValidSubagentParentId(parentSessionId)) throw new Error("Invalid parent session ID");
    this.worker = options.worker ?? defaultWorker;
    this.store = options.store;
    this.onOperationUsage = options.onOperationUsage;
    this.authorize = options.authorize;
    this.workspaces = options.workspaces ?? DEFAULT_WORKSPACE_OPS;
    if (this.store) {
      try {
        const restored = [...(this.store.loadAttempts?.(parentSessionId) ?? []), ...this.store.load(parentSessionId)];
        for (const value of restored.sort((a, b) => a.attempt - b.attempt)) {
          const run = restoreSubagentRun(value, parentSessionId);
          if (!run) continue;
          try {
            this.children.set(run.id, { run, assignment: this.assignment(run), activity: [] });
            this.settledAttempts.set(`${run.id}:${run.attempt}`, this.snapshot(run));
            if (!run.resultAcknowledged) this.results.set(`${run.id}:${run.attempt}`, this.snapshot(run));
            else this.results.delete(`${run.id}:${run.attempt}`);
          } catch {
          }
        }
      } catch {
      }
    }
    this.reclaimWorkspaces();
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
    if (!enabled) for (const child of this.children.values()) this.stop(child.run.id);
    this.notify(true);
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
    return Object.freeze({
      title: value.title, prompt: value.prompt, context: value.context, cwd: value.cwd, provider: value.provider, model: value.model,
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

  private activeCount(): number {
    return [...this.children.values()].filter((child) => child.controller !== undefined).length;
  }

  private assertCapacity(additional: number): void {
    if (this.activeCount() + additional > 3) throw new Error("At most three subagents may run concurrently");
  }

  private holdsScope(child: Child): boolean {
    if (modeOf(child.run) !== "implement") return false;
    if (child.controller) return true;
    const integration = child.run.integration;
    return Boolean(child.run.workspace?.isolation === "worktree" && (!integration || PENDING_INTEGRATIONS.has(integration.status)));
  }

  private assertScopeAvailable(assignment: SubagentAssignment, self?: string): void {
    if (modeOf(assignment) !== "implement") return;
    for (const other of this.children.values()) {
      if (other.run.id === self || !this.holdsScope(other)) continue;
      const overlap = scopesOverlap(assignment.scope!, other.run.scope ?? []);
      if (!overlap) continue;
      throw new Error(other.controller
        ? `Scope overlaps running subagent "${other.run.title}" (${other.run.id}) at ${overlap}. Give each implementation child a disjoint scope.`
        : `Scope overlaps subagent "${other.run.title}" (${other.run.id}) whose changes await integration at ${overlap}. Apply or discard them with subagent.integrate first.`);
    }
  }

  ownerOf(path: string): SubagentRun | undefined {
    for (const child of this.children.values()) {
      if (child.controller && modeOf(child.run) === "implement" && scopeContains(child.run.scope ?? [], path)) return this.snapshot(child.run);
    }
    return undefined;
  }

  private siblings(self: string): readonly SubagentSibling[] {
    return [...this.children.values()]
      .filter((child) => child.run.id !== self && child.controller)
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
    const child: Child = { assignment, activity: [], run: { ...assignment, id: randomUUID(), parentSessionId: this.parentSessionId, attempt: 1, status: "running", recovery: "fresh", createdAt: now, startedAt: now, updatedAt: now, events: [] } };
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
    const reportLength = (previous.report ?? previous.lastKnownSummary?.report ?? "").length;
    const delivered = previous.deliveredReportChars ?? (previous.resultAcknowledged ? reportLength : 0);
    if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0 || offset > delivered ||
        !Number.isSafeInteger(length) || length! < 0 || offset + length! > reportLength)) return;
    const deliveredReportChars = offset === undefined ? reportLength : Math.max(delivered, offset + length!);
    if (deliveredReportChars === delivered && previous.resultAcknowledged === (deliveredReportChars >= reportLength)) return;
    const run = this.snapshot({ ...previous, deliveredReportChars, resultAcknowledged: deliveredReportChars >= reportLength });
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

  stop(id: string, attempt?: number): void {
    const child = this.child(id, attempt);
    if (!child.controller || child.run.status !== "running" || child.integrating) return;
    child.run = { ...child.run, status: "stopping", updatedAt: Date.now(), report: undefined, error: "Stopped by parent" };
    child.controller.abort(new Error("Stopped by parent"));
    this.changed(child, true);
  }

  restart(id: string, value?: SubagentFollowup, options: { attempt?: number | undefined; fresh?: boolean } = {}): SubagentRun {
    this.assertAvailable();
    const child = this.child(id, options.attempt);
    if (child.controller || child.integrating) throw new Error("Wait for the previous attempt and any integration to settle before restarting");
    const followup = this.followup(value);
    if (options.fresh && followup) throw new Error("A fresh restart cannot include a follow-up.");
    this.assertUnique(child.assignment);
    this.assertCapacity(1);
    this.assertScopeAvailable(child.assignment, id);
    this.assertLaunchModels();
    const previous = this.snapshot(child.run);
    const workspace = this.restartWorkspace(previous, Boolean(options.fresh));
    this.settledAttempts.set(`${previous.id}:${previous.attempt}`, previous);
    this.store?.saveAttempt?.(previous);
    if (options.fresh || followup || child.checkpoint?.finished || workspace !== previous.workspace) child.checkpoint = undefined;
    child.touched = undefined;
    const now = Date.now();
    const events = options.fresh ? [] : this.restartEvents(previous, now, followup);
    const recovery = child.checkpoint ? "exact" : events.length ? "history" : "fresh";
    child.run = { ...previous, ...child.assignment, attempt: previous.attempt + 1, status: "running", recovery, workspace,
      followup: options.fresh ? undefined : this.nextFollowup(previous, followup),
      lastKnownSummary: options.fresh ? undefined : previous.lastKnownSummary,
      startedAt: now, updatedAt: now, events, toolActivity: [], report: undefined, integration: undefined, error: undefined,
      resultAcknowledged: false, deliveredReportChars: 0, contextTokens: undefined, activeProvider: undefined, activeModel: undefined };
    this.launch(child, followup);
    return this.snapshot(child.run);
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
    if (followup) events.push({ kind: "notice", text: `Parent follow-up for attempt ${run.attempt + 1}:\n${excerpt(JSON.stringify(followup), 1024)}`, timestamp, sequence: events.at(-1)!.sequence + 1 });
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
    return Object.keys(result).length ? Object.freeze(result) : undefined;
  }

  private boundEvents(events: readonly SubagentEvent[]): readonly SubagentEvent[] {
    const retained = events.slice(-SUBAGENT_LIMITS.events);
    let total = retained.reduce((sum, event) => sum + event.text.length, 0);
    while (total > SUBAGENT_LIMITS.chars && retained.length > 1) total -= retained.shift()!.text.length;
    return retained.map((event) => ({ ...event, text: event.text.slice(0, SUBAGENT_LIMITS.chars) }));
  }

  private isCurrent(child: Child, controller: AbortController): boolean {
    return !this.disposed && this.children.get(child.run.id) === child && child.controller === controller && !controller.signal.aborted;
  }

  private workerHooks(child: Child, controller: AbortController): Pick<Parameters<SubagentWorker>[0], "emit" | "noteRoute" | "noteContextTokens" | "saveSummary" | "saveCheckpoint"> {
    return {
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
        child.checkpoint = structuredClone(checkpoint);
        if (child.run.recovery === "exact") return;
        child.run = { ...child.run, recovery: "exact" };
        this.changed(child);
      },
    };
  }

  private launch(child: Child, followup?: SubagentFollowup): void {
    const controller = new AbortController();
    child.liveSequence = undefined;
    child.liveActivity = undefined;
    child.controller = controller;
    const id = child.run.id;
    const modelChain = resolveSubagentModelChain();
    const hooks = this.workerHooks(child, controller);
    const implement = modeOf(child.run) === "implement";
    inFlight.set(controller, fingerprint(this.parentSessionId, child.assignment));
    this.changed(child, true);
    void Promise.resolve().then(async () => {
      controller.signal.throwIfAborted();
      const workspace = implement ? await this.ensureWorkspace(child, controller, hooks.emit) : undefined;
      controller.signal.throwIfAborted();
      return this.workerContext.run(true, () => this.worker({
        ...hooks, run: this.snapshot(child.run), signal: controller.signal, followup, modelChain,
        contextLimitTokens: () => child.run.contextLimitTokens,
        ...(workspace ? { workspace, authorize: this.authorize, siblings: () => this.siblings(id),
          recordMutation: (path: string) => { if (child.controller === controller) (child.touched ??= new Set()).add(path); },
        } : {}),
        recordOperationUsage: (snapshot) => { if (!this.disposed) this.onOperationUsage?.(snapshot, id); },
        checkpoint: child.checkpoint ? structuredClone(child.checkpoint) : undefined,
      }));
    }).then(
      async (report) => this.settle(child, controller, report, undefined, implement ? await this.finishWorkspace(child, controller, report) : undefined),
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

  private async finishWorkspace(child: Child, controller: AbortController, report?: string): Promise<SubagentIntegration | undefined> {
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
        const integration = await this.workspaces.integrate(workspace, { label: `subagent:${child.run.title}`, hold: !apply });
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

  async integrate(id: string, action: "apply" | "discard"): Promise<SubagentRun> {
    if (this.disposed) throw new Error("Subagent manager is disposed");
    const child = this.child(id);
    if (child.controller || child.integrating) throw new Error("Wait for the subagent and any integration to settle before integrating its changes");
    const workspace = child.run.workspace;
    if (!workspace || workspace.isolation !== "worktree") throw new Error("This subagent has no isolated changes to integrate");
    const previous = child.run.integration;
    if (previous && FINAL_INTEGRATIONS.has(previous.status)) throw new Error(`Its changes were already ${previous.status}`);
    const run = child.run;
    child.integrating = true;
    try {
      return await this.serialize(async () => {
        if (this.disposed || this.children.get(id) !== child) throw new Error("Subagent changed before integration");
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
    }
  }

  private async resolveWorkspace(workspace: SubagentWorkspace, run: SubagentRun, action: "apply" | "discard"): Promise<SubagentIntegration> {
    if (action === "discard") {
      await this.workspaces.remove(workspace);
      return Object.freeze({ status: "discarded", files: run.integration?.files ?? [] });
    }
    const result = await this.workspaces.integrate(workspace, { label: `subagent:${run.title}`, force: true });
    await this.cleanupIntegratedWorkspace(workspace, result);
    return result;
  }

  private settle(child: Child, controller: AbortController, report?: string, error?: unknown, integration?: SubagentIntegration): void {
    inFlight.delete(controller);
    if (child.controller !== controller) return;
    child.controller = undefined;
    child.integrating = false;
    if (this.children.get(child.run.id) !== child) return;
    this.settleLive(child);
    const stopped = controller.signal.aborted;
    const failed = !stopped && (error !== undefined || typeof report !== "string" || !report.trim());
    const status = typeof report === "string" ? subagentReportStatus(report, modeOf(child.run)) : undefined;
    const oversized = typeof report === "string" && Buffer.byteLength(report) > SUBAGENT_LIMITS.report;
    const invalidReport = !failed && typeof report === "string" && /^Status:/i.test(report.trimStart()) && !status;
    try {
      child.run = this.snapshot({
        ...child.run, ...(integration ? { integration } : {}), updatedAt: Date.now(), status: stopped ? "stopped" : failed || invalidReport || oversized ? "error" : status ?? "completed",
        report: stopped || failed || invalidReport || oversized ? undefined : report,
        lastKnownSummary: stopped || failed || invalidReport || oversized ? child.run.lastKnownSummary
          : { attempt: child.run.attempt, status: status ?? "completed", report: report! },
        resultAcknowledged: false,
        deliveredReportChars: 0,
        error: stopped ? "Stopped by parent" : oversized ? "Worker report exceeds the storage safety limit" : invalidReport ? "Worker returned an invalid report" : failed ? sanitizeSubagentText(error instanceof Error ? error.message : error === undefined ? "Worker returned no report" : String(error)).slice(0, 4096) : undefined,
      });
    } catch (failure) {
      child.run = this.snapshot({
        ...child.run, updatedAt: Date.now(), status: "error", report: undefined,
        error: failure instanceof Error ? failure.message : "Worker report could not be retained",
      });
    }
    if (!this.disposed) {
      child.activity.push({ sequence: (child.run.events.at(-1)?.sequence ?? 0) + 1, kind: "notice", timestamp: Date.now(),
        text: `${child.run.status} · attempt ${child.run.attempt}${child.run.error ? `\n${child.run.error}` : ""}${child.run.report ? `\n\n## Report\n${child.run.report}` : ""}` });
      this.settledAttempts.set(`${child.run.id}:${child.run.attempt}`, this.snapshot(child.run));
      this.results.set(`${child.run.id}:${child.run.attempt}`, this.snapshot(child.run));
      this.changed(child, true);
    }
  }

  async wait(id: string, timeoutMs?: number, signal?: AbortSignal): Promise<SubagentRun> {
    return (await this.waitFor([id], timeoutMs, signal))!;
  }

  async waitAny(ids?: readonly string[], timeoutMs?: number, signal?: AbortSignal): Promise<SubagentRun | undefined> {
    this.assertWait(timeoutMs, signal);
    if (!ids && this.results.size) return this.results.values().next().value;
    return this.waitFor(ids ?? [...this.children.values()].filter((child) => !terminal(child.run.status)).map((child) => child.run.id), timeoutMs, signal);
  }

  private assertWait(timeoutMs?: number, signal?: AbortSignal): void {
    if (this.disposed) throw new Error("Subagent manager is disposed");
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647)) throw new Error("Wait timeout must be an integer between 0 and 2147483647 milliseconds");
    signal?.throwIfAborted();
  }

  private async waitFor(ids: readonly string[], timeoutMs?: number, signal?: AbortSignal): Promise<SubagentRun | undefined> {
    this.assertWait(timeoutMs, signal);
    const runs = ids.map((id) => this.get(id));
    if (runs.some((run) => !run)) throw new Error("Unknown child ID in this session");
    const ready = runs.find((run) => run && terminal(run.status));
    if (ready || timeoutMs === 0 || !runs.length) return ready ?? runs[0];
    return new Promise((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        this.waiters.delete(waiter);
      };
      const fail = (error: Error): void => { cleanup(); reject(error); };
      const finish = (): void => {
        const current = ids.map((id) => this.get(id));
        cleanup();
        if (current.some((run) => !run)) reject(new Error("Subagent record was removed"));
        else resolve(current.find((run) => run && terminal(run.status)) ?? current[0]);
      };
      const abort = (): void => { cleanup(); reject(signal?.reason ?? new DOMException("Aborted", "AbortError")); };
      const waiter: Waiter = { reject: fail, check: () => {
        if (ids.some((id) => { const run = this.get(id); return !run || terminal(run.status); })) finish();
      } };
      const timer = timeoutMs === undefined ? undefined : setTimeout(finish, timeoutMs);
      this.waiters.add(waiter);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
    });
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
    this.checkWaiters();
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
      if (terminal(child.run.status)) this.store.saveAttempt?.(this.snapshot(child.run));
    } catch (error) {
      const text = `History save failed: ${sanitizeSubagentText(error instanceof Error ? error.message : String(error)).slice(0, 1024)}`;
      if (child.run.events.at(-1)?.text !== text) child.run = { ...child.run, events: this.boundEvents([...child.run.events, { kind: "notice", text, timestamp: Date.now(), sequence: (child.run.events.at(-1)?.sequence ?? 0) + 1 }]) };
      this.notify();
    }
  }

  private settleLive(child: Child): void {
    if (child.liveActivity) child.activity.push(child.liveActivity);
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
    child.activity.push({ ...entry, text: event.text });
    return events;
  }

  dispose(): void {
    if (this.disposed) return;
    this.active = false;
    for (const child of this.children.values()) {
      this.stop(child.run.id);
      this.settleLive(child);
      this.flush(child);
    }
    this.disposed = true;
    for (const child of this.children.values()) child.checkpoint = undefined;
    clearTimeout(this.notificationTimer);
    this.listeners.clear();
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
    this.results.clear();
    this.settledAttempts.clear();
    this.checkWaiters();
    this.store?.remove(this.parentSessionId);
    this.notify(true);
  }
}

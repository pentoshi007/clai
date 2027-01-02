import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { isValidSubagentParentId, restoreSubagentRun, sanitizeSubagentRun, sanitizeSubagentText, SUBAGENT_LIMITS } from "../../store/subagents.js";
import { subagentReportStatus, validatorVerdict } from "./report.js";
import { acknowledgedDelivery, PAUSE_DECISION } from "./handoff.js";
import { abortedSettlement, rejectsSavedHistory, settlementNotice, workerSettlement } from "./settlement.js";
import { resolveSubagentModelChain, subagentModelChainBlocked, type SubagentModelRoute } from "./model-chain.js";
import { DEFAULT_IDENTITY, type Identity } from "../../identity.js";
import type { ReasoningPreference } from "../../types.js";
import type { MainThinkingContext } from "./reasoning.js";
import type { SubagentActivity, SubagentPause, SubagentAssignment, SubagentCheckpoint, SubagentEvent, SubagentFollowup, SubagentIntegrateAction, SubagentIntegration, SubagentMessage, SubagentMessageDraft, SubagentMessagePriority, SubagentRun, SubagentSibling, SubagentStore, SubagentToolAuthorizer, SubagentWorker, SubagentWorkerInput, SubagentWorkspace } from "./types.js";
import type { AgentEvent } from "../events.js";
import type { OperationUsageSnapshot } from "../../llm/operation-usage.js";
import { generationTokensPerSecond, type GenerationProgress } from "../../llm/generation-metrics.js";
import type { McpRuntime } from "../../mcp/runtime.js";
import { attemptSettled, attemptStarted, followupNotice } from "./lifecycle-events.js";
import { drainMessages, enqueueMessage, MAILBOX_LIMITS, messageToMain, messageToSubagent } from "./mailbox.js";
import { MAX_SHARED_FILES, scopeWithin, validSharedFiles } from "./scope.js";
import { foldPathCase } from "../../os/case-folding.js";
import { awaitsPauseDecision, isLiveSubagentRun, readySubagentRun, subagentAwaitsIntegration } from "./attention.js";
import { workerLimits } from "./worker-budget.js";
import { compactCheckpoint } from "./compact-checkpoint.js";
import { cleanDebriefPayload, parseHackerAssignment } from "./hacker-assignment.js";
import { HackerLeaseRegistry, hackerScopeConflict, type LeaseRecord } from "./hacker-leases.js";
import { OrchestrationStore, sameOrchestrationDir } from "./orchestration-store.js";
import type { OrchestrationSummary } from "./hacker-orchestrator-gate.js";
import { emptyTargetScope, findingNumber, ownsSurfaceFileName, SubagentAdmissionError, type DebriefPayload, type EngagementType, type HackerSubagentRole, type OrchestrationPhase, type OrchestrationState, type ReviewQueueEntry, type ReviewQueuePriority, type ReviewState, type ReviewVerdict } from "./hacker-types.js";
import { parseDebrief } from "./hacker-engines/debrief-parser.js";
import { lintReporterSubmission } from "./reporter-lint.js";
import { buildEngagementSummary, type CacheObservation } from "./engagement-summary.js";
import type { EngagementPolicyEngine } from "../../safety/engagement-policy.js";
import { mergeShard } from "./shard-merger.js";
import { FileGuard, fileVersions } from "../../tools/fs/file-versions.js";
import { claimOwnerId, claimRegistry, claimRoot, gitRootOf, type ClaimPorts } from "./claims.js";
import { ElsewhereRuns } from "./elsewhere-runs.js";
import { ChangeJournal, pruneJournals } from "./change-journal.js";
import { fileKey } from "../../tools/fs.js";
import { readSafeFile } from "./atomic-store.js";
import { engagementTypeAt } from "./engagement-type.js";
import { DEFAULT_SUBAGENT_CAPACITY, MAX_SUBAGENT_CAPACITY } from "./types.js";
import { isSubagentContextLimit } from "./context-limit.js";
import { excerpt, TOOL_ACTIVITY_CHARS, TOOL_ACTIVITY_LIMIT } from "./diagnostics.js";
import {
  discardedFiles,
  mergedFiles,
  integrateSubagentWorkspace,
  prepareSubagentWorkspace,
  rebaseSubagentWorkspace,
  removeSubagentWorkspace,
  sweepSubagentWorktrees,
  syncCheckoutPatch,
  workspaceAvailable,
  writeCheckoutLease,
  WORKTREE_NEEDS_GIT,
  WORKTREE_NEEDS_REPOSITORY,
} from "./workspace.js";
import { gitExecutable } from "../../os/git-executable.js";

export interface SubagentWorkspaceOps {
  readonly prepare: typeof prepareSubagentWorkspace;
  readonly integrate: typeof integrateSubagentWorkspace;
  readonly remove: typeof removeSubagentWorkspace;
  readonly available: typeof workspaceAvailable;
  readonly rebase: typeof rebaseSubagentWorkspace;
  readonly sweep?: typeof sweepSubagentWorktrees | undefined;
  readonly lease?: typeof writeCheckoutLease | undefined;
  readonly syncPatch?: typeof syncCheckoutPatch | undefined;
}

const DEFAULT_WORKSPACE_OPS: SubagentWorkspaceOps = {
  prepare: prepareSubagentWorkspace,
  integrate: integrateSubagentWorkspace,
  remove: removeSubagentWorkspace,
  available: workspaceAvailable,
  rebase: rebaseSubagentWorkspace,
  sweep: sweepSubagentWorktrees,
  lease: writeCheckoutLease,
  syncPatch: syncCheckoutPatch,
};

const FINAL_INTEGRATIONS: ReadonlySet<SubagentIntegration["status"]> = new Set(["applied", "none", "discarded", "direct"]);
const REBASABLE: ReadonlySet<string> = new Set(["held", "conflict", "failed"]);
const LISTED_LINKS = 20;
const PATCH_CHARS = 16_000;
const ISOLATIONS: ReadonlySet<SubagentAssignment["isolation"]> = new Set([undefined, "shared", "worktree"]);
const modeOf = (run: Pick<SubagentAssignment, "mode">): "research" | "implement" => run.mode ?? "research";
const isolationOf = (run: Pick<SubagentRun, "isolation" | "workspace">): "shared" | "worktree" => run.workspace?.isolation ?? run.isolation ?? "shared";
const claimRootOf = (run: Pick<SubagentRun, "cwd"> & Partial<Pick<SubagentRun, "workspace">>): string => run.workspace?.source ?? claimRoot(run.cwd);
const writeCapable = (run: SubagentAssignment): boolean => run.mode === "implement" || run.role !== undefined;
const writerName = (run: SubagentRun): string => `subagent "${run.title}" (${run.id})`;
const noteMerge = (title: string, path: string): void => fileVersions.noteWrite(fileKey(path), `${title} (merge)`);

type Child = {
  run: SubagentRun;
  assignment: SubagentAssignment;
  liveSequence?: number | undefined;
  generation?: GenerationProgress | undefined;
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
  reservation?: Promise<{ readonly dropped: readonly string[] }> | undefined;
  journal?: ChangeJournal | undefined;
};
type Waiter = { check: () => void; reject: (error: Error) => void };
type StopSource = "main" | "user";
export type SubagentStopOutcome = "stopping" | "stopped" | "integrating" | "idle";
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
const inFlight = new Map<AbortController, { readonly fingerprint: string; readonly id: string }>();

function resumableCheckpoint(saved: SubagentCheckpoint | undefined, identity: Identity, followup: SubagentFollowup | undefined): SubagentCheckpoint | undefined {
  if (!saved || (saved.identity && saved.identity !== identity)) return undefined;
  const reusableReport = saved.route && !saved.pending && saved.messages[0]?.role === "system" && saved.messages.at(-1)?.role === "assistant";
  if (saved.finished && !reusableReport) return undefined;
  return followup ? { ...saved, pendingFollowup: followup } : saved;
}
const fingerprint = (parentSessionId: string, assignment: SubagentAssignment): string => createHash("sha256").update(JSON.stringify([
  parentSessionId, assignment.prompt, assignment.context ?? "", assignment.cwd, assignment.provider, assignment.model,
  modeOf(assignment), assignment.scope ?? [], implementOptions(assignment), assignment.role ?? "", assignment.targetDir ?? "",
  assignment.targetScope ?? null, assignment.requiredReferences ?? [], assignment.parentFindingIds ?? [], assignment.cleanRoom ?? false,
])).digest("hex");

const normPath = (path: string): string => foldPathCase(path.replace(/\\/g, "/"));

function sameOrInside(parent: string, child: string): boolean {
  const left = normPath(parent);
  const right = normPath(child);
  return right === left || right.startsWith(left.endsWith("/") ? left : `${left}/`);
}

function sameDir(left: string, right: string): boolean {
  return sameOrInside(left, right) && sameOrInside(right, left);
}

function ownsSubmissionPath(run: SubagentRun, base: string, absolute: string, includeDescendants: boolean): boolean {
  const parentIds = run.parentFindingIds ?? [];
  if (!parentIds.length) return false;
  const submissionRoot = join(base, "submission");
  if (sameDir(submissionRoot, absolute)) return includeDescendants;
  if (!sameOrInside(submissionRoot, absolute)) return false;
  const first = relative(submissionRoot, absolute).split(sep)[0] ?? "";
  const number = findingNumber(first);
  return number !== undefined && parentIds.some((id) => findingNumber(id) === number);
}

function ownsHackerPath(run: SubagentRun, path: string, includeDescendants: boolean): boolean {
  const base = resolve(run.targetDir ?? run.cwd);
  const absolute = resolve(base, path);
  const shard = join(base, ".clai-orchestration", "runs", run.id);
  if (sameOrInside(shard, absolute)) return true;
  if (includeDescendants && sameOrInside(absolute, shard)) return true;
  if (run.role === "hacker_reporter") return ownsSubmissionPath(run, base, absolute, includeDescendants);
  return ownsSurfacePath(run, base, absolute, includeDescendants);
}

function ownsSurfacePath(run: SubagentRun, base: string, absolute: string, includeDescendants: boolean): boolean {
  if (run.role !== "hacker_recon" && run.role !== "hacker_tester") return false;
  const surfaces = join(base, "surfaces");
  if (sameDir(absolute, surfaces)) return includeDescendants;
  return sameDir(dirname(absolute), surfaces) && ownsSurfaceFileName(run.role, run.targetScope?.surfaceIds ?? [], basename(absolute));
}

function matchesFindingId(findingId: string, ids: readonly string[]): boolean {
  return ids.some((id) => {
    const left = findingNumber(id);
    const right = findingNumber(findingId);
    return left !== undefined && right !== undefined ? left === right : id.trim().toUpperCase() === findingId.trim().toUpperCase();
  });
}

const ROLE_PHASE: Readonly<Record<HackerSubagentRole, OrchestrationPhase>> = {
  hacker_recon: "recon", hacker_tester: "testing", hacker_reviewer: "global_review",
  hacker_validator: "validation_gate", hacker_reporter: "reporting",
};

const PHASE_RANK: Partial<Record<OrchestrationPhase, number>> = {
  entry_router: 0, init: 1, recon: 2, recon_review: 3, plan_partitions: 4, testing: 5,
  global_review: 6, validation_gate: 7, reporting: 8, complete: 9, partial_blocked: 9,
};

function advancePhaseForRole(current: OrchestrationPhase, role: HackerSubagentRole): OrchestrationPhase {
  if (current === "paused_by_user" || current === "followup_qa") return ROLE_PHASE[role];
  return (PHASE_RANK[current] ?? 0) <= (PHASE_RANK[ROLE_PHASE[role]] ?? 0) ? ROLE_PHASE[role] : current;
}

function reviewClosedState(state: ReviewState | undefined): boolean {
  return state === "accepted" || state === "followup_sent" || state === "archived";
}

function partitionStatusFor(run: SubagentRun): "completed" | "partial" {
  return run.status === "completed" ? "completed" : "partial";
}

function statePartitionCounts(state: OrchestrationState | undefined): Pick<OrchestrationSummary, "pendingPartitions" | "unvalidatedFindings" | "staleReports"> {
  return {
    pendingPartitions: state ? state.partitions.filter((partition) => partition.status === "queued").length : 0,
    unvalidatedFindings: state ? state.findings.filter((finding) => !finding.validationVerdict).length : 0,
    staleReports: state ? state.findings.filter((finding) => finding.reportEvidenceVersion !== undefined && finding.reportEvidenceVersion < finding.evidenceVersion).length : 0,
  };
}

function reviewNextActiveKey(currentKey: string | undefined, key: string, state: ReviewState): string | undefined {
  if (state === "in_review") return key;
  return currentKey === key ? undefined : currentKey;
}

function normalizePhaseAfter(nextPhase: OrchestrationPhase | undefined, verdict: string, current: OrchestrationPhase): OrchestrationPhase {
  if (nextPhase) return nextPhase;
  return verdict === "reopen_recon" ? "recon" : current;
}

function assignmentScopeCheck(value: SubagentAssignment, mode: "research" | "implement"): void {
  if (value.role && mode === "implement") throw new Error("Hacker roles cannot use mode=implement.");
  const scope = value.scope;
  if (mode === "implement" && !validScopeList(scope)) throw new Error("Implementation subagents require a scope of 1 to 32 owned paths");
  if (mode === "research" && scope !== undefined) throw new Error("scope applies only to implementation subagents");
  implementOptionsCheck(value, mode);
}

const validScopeList = (scope: unknown): boolean => Array.isArray(scope) && scope.length > 0 && scope.length <= 32
  && scope.every((entry) => typeof entry === "string" && entry.trim().length > 0 && entry.length <= 4096);

function implementOptionsCheck(value: SubagentAssignment, mode: "research" | "implement"): void {
  const implementOnly = value.fixedScope !== undefined || value.sharedFiles !== undefined || value.isolation !== undefined;
  if (mode === "research" && implementOnly) throw new Error("fixedScope, shared and isolation apply only to implementation subagents");
  if (!ISOLATIONS.has(value.isolation)) throw new Error('isolation must be "shared" or "worktree"');
  if (value.fixedScope !== undefined && typeof value.fixedScope !== "boolean") throw new Error("fixedScope must be a boolean");
  if (value.sharedFiles !== undefined && !validSharedFiles(value.sharedFiles, claimRoot(value.cwd))) throw new Error(`shared must list at most ${MAX_SHARED_FILES} literal files inside the project root`);
}

function implementOptions({ fixedScope, sharedFiles, isolation }: SubagentAssignment): Pick<SubagentAssignment, "fixedScope" | "sharedFiles" | "isolation"> {
  return {
    ...(isolation === "worktree" ? { isolation } : {}),
    ...(fixedScope === true ? { fixedScope } : {}),
    ...(sharedFiles?.length ? { sharedFiles: Object.freeze([...sharedFiles]) } : {}),
  };
}

function assertIsolationAvailable({ isolation, cwd }: SubagentAssignment): void {
  if (isolation !== "worktree") return;
  if (!gitExecutable()) throw new Error(WORKTREE_NEEDS_GIT);
  if (!gitRootOf(cwd)) throw new Error(WORKTREE_NEEDS_REPOSITORY);
}

function assertIntegrable(workspace: SubagentWorkspace, previous: SubagentIntegration | undefined, action: "apply" | "discard"): void {
  const status = previous?.status;
  if (workspace.isolation === "worktree") {
    if (status && FINAL_INTEGRATIONS.has(status)) throw new Error(`Its changes were already ${status}`);
    return;
  }
  if (action === "apply" && status !== "discarded") throw new Error("Shared runs are already in the tree. Use discard to revert them.");
  if (action === "discard" && status === "discarded") throw new Error("Its changes were already discarded");
}

function assertRebasable(workspace: SubagentWorkspace, integration: SubagentIntegration | undefined): void {
  if (workspace.isolation !== "worktree") throw new Error("Rebase applies only to worktree children.");
  if (!REBASABLE.has(integration?.status ?? "")) throw new Error("Rebase needs a worktree run whose changes are held, conflicting or failed.");
}

const rebaseFollowup = (conflicts: readonly string[]): string => conflicts.length
  ? excerpt(`The project changed. Its changes were merged into your checkout with conflicts in: ${conflicts.join(", ")}. Resolve the markers, re-run your checks, then report.`, 4000)
  : "The project changed and merged cleanly into your checkout. Re-run your checks, then report.";

function droppedLinks(dropped: readonly string[] | undefined): string {
  if (!dropped?.length) return "";
  const more = dropped.length > LISTED_LINKS ? ` and ${dropped.length - LISTED_LINKS} more` : "";
  return ` Not linked (limit 256): ${dropped.slice(0, LISTED_LINKS).join(", ")}${more}.`;
}

function discardedIntegration(journal: ChangeJournal, { kept }: { readonly kept: readonly string[] }): SubagentIntegration {
  const detail = kept.length ? { conflicts: Object.freeze([...kept]), detail: excerpt(`Kept ${kept.length} files changed by others after this child: ${kept.join(", ")}.`, 1024) } : {};
  return Object.freeze({ status: "discarded", files: journal.changes(), ...detail });
}

function assignmentTextCheck(value: SubagentAssignment): void {
  for (const [name, maximum] of [["title", SUBAGENT_LIMITS.title], ["prompt", SUBAGENT_LIMITS.prompt], ["context", SUBAGENT_LIMITS.context], ["cwd", 4096], ["provider", 128], ["model", 256]] as const) {
    const text = value[name];
    if (name === "context" && (text === undefined || text === "")) continue;
    if (typeof text !== "string" || (name !== "context" && !sanitizeSubagentText(text).trim()) || text.length > maximum) throw new Error(`${name} must be a non-empty string of at most ${maximum} characters`);
  }
}

function partitionsOnStart(state: OrchestrationState, run: SubagentRun): OrchestrationState["partitions"] {
  return state.partitions.map((partition) => {
    if (partition.assignedChildId && partition.assignedChildId !== run.id) return partition;
    const sharesSurface = partition.targetScope.surfaceIds.some((id) => run.targetScope?.surfaceIds.includes(id));
    if (partition.assignedChildId !== run.id && !sharesSurface) return partition;
    return { ...partition, status: "assigned" as const, assignedChildId: run.id };
  });
}

function mergeReviewQueue(queue: readonly ReviewQueueEntry[], key: string, entry: ReviewQueueEntry): ReviewQueueEntry[] {
  const exists = queue.some((item) => item.key === key);
  const demoted = queue.map((item) => {
    if (item.key === key) return entry;
    return entry.state === "in_review" && item.state === "in_review" ? { ...item, state: "queued" as const } : item;
  });
  return exists ? demoted : [...demoted, entry];
}

function withValidatorVerdict(state: OrchestrationState, run: SubagentRun): readonly OrchestrationState["findings"][number][] {
  if (run.role !== "hacker_validator" || !run.report) return state.findings;
  const verdict = validatorVerdict(run.report);
  if (!verdict) return state.findings;
  const ids = run.parentFindingIds ?? [];
  return state.findings.map((finding) => (ids.length ? matchesFindingId(finding.id, ids) : false) ? { ...finding, validationVerdict: verdict } : finding);
}

function settledToState(state: OrchestrationState, run: SubagentRun, reportPath: string): OrchestrationState {
  const reviewerCompleted = run.role === "hacker_reviewer" && run.status === "completed";
  const round = state.reviewerRounds + (reviewerCompleted ? 1 : 0);
  const reviewerHistory = reviewerCompleted
    ? [...state.reviewerHistory, { round, reportPath, gapsIssued: [], resolvedGaps: [] }].slice(-32)
    : state.reviewerHistory;
  const partitions = state.partitions.map((partition) => partition.assignedChildId === run.id ? { ...partition, status: partitionStatusFor(run) } : partition);
  return { ...state, findings: withValidatorVerdict(state, run), partitions, reviewerRounds: round, reviewerHistory };
}

function firstDefinedTime(preferred: number | undefined, fallback: number | undefined): number | undefined {
  return preferred !== undefined ? preferred : fallback;
}

function buildReviewQueueEntry(run: SubagentRun, existing: ReviewQueueEntry | undefined, state: ReviewState, extra?: { startedReviewAt?: number; resolvedAt?: number }): ReviewQueueEntry {
  const startedReviewAt = firstDefinedTime(extra?.startedReviewAt, existing?.startedReviewAt);
  const resolvedAt = firstDefinedTime(extra?.resolvedAt, existing?.resolvedAt);
  return {
    key: `${run.id}:${run.attempt}`, childId: run.id, attempt: run.attempt, role: run.role!,
    priority: run.reviewPriority ?? computeReviewPriority(run),
    reason: existing?.reason ?? reviewReasonFor(run),
    state, enqueuedAt: existing?.enqueuedAt ?? Date.now(),
    ...(startedReviewAt !== undefined ? { startedReviewAt } : {}),
    ...(resolvedAt !== undefined ? { resolvedAt } : {}),
    summaryLine: existing?.summaryLine ?? excerpt(sanitizeSubagentText(run.report ?? run.error ?? run.title), 180),
  };
}

function reviewReasonFor(run: SubagentRun): ReviewQueueEntry["reason"] {
  if (run.outbox?.some((message) => message.priority === "urgent")) return "critical_alert";
  if (run.status === "error") return "error";
  if (run.status === "partial" || run.status === "stopped" || run.status === "paused") return "partial";
  return "completed";
}

function hasReportedFindings(report: string | undefined): boolean {
  if (!report) return false;
  const sections = report.split(/^##\s+/m).slice(1);
  const findings = sections.find((section) => /^findings\b/i.test(section));
  if (!findings) return false;
  const newline = findings.indexOf("\n");
  const body = newline < 0 ? "" : findings.slice(newline + 1).trim();
  return Boolean(body && !/^(?:no findings|none|n\/a)[.\s]*$/i.test(body));
}

function computeReviewPriority(run: SubagentRun): ReviewQueuePriority {
  if (run.reviewPriority !== undefined) return run.reviewPriority;
  if (run.outbox?.some((message) => message.priority === "urgent")) return 0;
  if (run.status === "error") return 3;
  if (run.status === "completed" && (run.debrief?.spinoffSurfaces.length || hasReportedFindings(run.report))) return 1;
  return 2;
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

export class SubagentManager {
  private active = false;
  private disposed = false;
  private limit = DEFAULT_SUBAGENT_CAPACITY;
  private latestQueuedAt = 0;
  private findingSnapshot: OrchestrationState["findings"] | undefined;
  private hackerCapacity = false;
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
  private readonly mainThinking: (() => MainThinkingContext | undefined) | undefined;
  private readonly store: SubagentStore | undefined;
  private readonly onOperationUsage: ((snapshot: OperationUsageSnapshot, subagentId: string) => void) | undefined;
  private readonly authorize: SubagentToolAuthorizer | undefined;
  private readonly askUser: SubagentWorkerInput["askUser"];
  private readonly requestSecret: SubagentWorkerInput["requestSecret"];
  private readonly acquirePrompt: SubagentWorkerInput["acquirePrompt"];
  private readonly engagementPolicy: (() => EngagementPolicyEngine) | undefined;
  private mainGuard?: FileGuard | undefined;
  private readonly mcp: McpRuntime | undefined;
  private readonly workspaces: SubagentWorkspaceOps;
  private readonly leases = new HackerLeaseRegistry({ onChange: (leases) => this.persistLeases(leases) });
  private readonly elsewhere: ElsewhereRuns;
  private readonly stores = new Map<string, OrchestrationStore>();
  private readonly cacheObservations: CacheObservation[] = [];
  private integrationQueue: Promise<unknown> = Promise.resolve();
  private drainingInboxes = false;
  private drainSuspended = false;

  constructor(
    readonly parentSessionId: string,
    options: {
      worker?: SubagentWorker;
      store?: SubagentStore;
      onOperationUsage?: (snapshot: OperationUsageSnapshot, subagentId: string) => void;
      authorize?: SubagentToolAuthorizer;
      askUser?: SubagentWorkerInput["askUser"];
      requestSecret?: SubagentWorkerInput["requestSecret"];
      acquirePrompt?: SubagentWorkerInput["acquirePrompt"];
      engagementPolicy?: () => EngagementPolicyEngine;
      mcp?: McpRuntime | undefined;
      workspaces?: SubagentWorkspaceOps;
      identity?: () => Identity | undefined;
      mainThinking?: () => MainThinkingContext | undefined;
    } = {},
  ) {
    if (!isValidSubagentParentId(parentSessionId)) throw new Error("Invalid parent session ID");
    this.worker = options.worker ?? defaultWorker;
    this.identity = options.identity;
    this.mainThinking = options.mainThinking;
    this.store = options.store;
    this.onOperationUsage = options.onOperationUsage;
    this.authorize = options.authorize;
    this.askUser = options.askUser;
    this.requestSecret = options.requestSecret;
    this.acquirePrompt = options.acquirePrompt;
    this.engagementPolicy = options.engagementPolicy;
    this.mcp = options.mcp;
    this.workspaces = options.workspaces ?? DEFAULT_WORKSPACE_OPS;
    this.elsewhere = new ElsewhereRuns(parentSessionId, (id) => Boolean(this.children.get(id)?.controller), (id, pid) => this.elsewhereChanged(id, pid));
    this.restoreFromStore();
    this.reclaimWorkspaces();
    this.persistLeases([]);
  }

  private restoreFromStore(): void {
    if (!this.store) return;
    try {
      const current = this.store.load(this.parentSessionId);
      const latest = new Map(current.map((run) => [run.id, run.attempt]));
      const archived = this.store.loadAttempts?.(this.parentSessionId) ?? [];
      for (const value of archived) {
        if (latest.get(value.id) !== value.attempt) this.restoreAttempt(value, false);
      }
      for (const value of [...current].sort((left, right) => left.createdAt - right.createdAt)) this.restoreAttempt(value, true);
    } catch {
    }
    this.watchElsewhere();
  }

  private watchElsewhere(): void {
    for (const { run } of this.children.values()) {
      if (run.status === "stopped") void this.elsewhere.watch(run.id, claimRootOf(run));
    }
  }

  private elsewhereChanged(id: string, pid: number | undefined): void {
    const updated = this.reloadRun(id);
    if (pid === undefined || updated) this.notify();
  }

  private reloadRun(id: string): boolean {
    if (this.disposed || this.children.get(id)?.controller) return false;
    try {
      const value = this.store?.load(this.parentSessionId).find((run) => run.id === id);
      const previous = this.children.get(id)?.run;
      if (!value || (previous && previous.updatedAt === value.updatedAt && previous.status === value.status)) return false;
      this.restoreAttempt(value, true);
      return true;
    } catch {
      return false;
    }
  }

  runningElsewhere(id: string): number | undefined {
    return this.elsewhere.pid(id);
  }

  private assertHere(id: string): void {
    const pid = this.elsewhere.livePid(id);
    if (pid === undefined) return;
    throw new Error(`Subagent "${this.child(id).run.title}" is running in another clai process (pid ${pid}); manage it there or wait until it settles.`);
  }

  private holdLoaded(child: Child): void {
    try {
      void this.assertScopeAvailable(child.assignment, child.run.id, child.run, true)?.catch(() => undefined);
    } catch {
    }
  }

  private restoreAttempt(value: SubagentRun, current: boolean): void {
    try {
      const run = restoreSubagentRun(value, this.parentSessionId);
      if (!run) return;
      if (run.role && run.targetDir) this.orchestrationStoreFor(run.targetDir);
      const key = `${run.id}:${run.attempt}`;
      if (current) {
        const child: Child = { run, assignment: this.assignment(run), activity: [] };
        this.children.set(run.id, child);
        if (this.holdsScope(child)) this.holdLoaded(child);
        this.newestCreatedAt = Math.max(this.newestCreatedAt, run.createdAt);
        this.latestQueuedAt = Math.max(this.latestQueuedAt, run.queuedAt ?? 0);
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
      this.pauseOrchestrationStates();
    } else this.drainPendingInboxes();
    this.checkWaiters();
    this.notify(true);
  }

  get capacity(): number {
    return this.limit;
  }

  get userCapacity(): number {
    return this.limit;
  }

  setCapacity(limit: number): void {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SUBAGENT_CAPACITY) {
      throw new Error(`Choose a worker limit from 1 to ${MAX_SUBAGENT_CAPACITY}.`);
    }
    this.limit = limit;
    this.trimCheckpoints();
    this.drainPendingInboxes();
    this.notify(true);
  }

  reconcileHackerCapacity(active: boolean): void {
    if (this.hackerCapacity === active) return;
    this.hackerCapacity = active;
    this.drainPendingInboxes();
    this.notify(true);
  }

  private pauseOrchestrationStates(): void {
    for (const store of this.stores.values()) {
      try {
        const state = this.ownedState(store);
        if (state && state.phase !== "paused_by_user") {
          store.saveState({ ...state, phase: "paused_by_user", updatedAt: Date.now() });
        }
      } catch { }
    }
  }

  hackerLeases(): readonly LeaseRecord[] {
    return this.leases.list();
  }

  setImplementationAllowed(allowed: boolean): void {
    this.canImplement = allowed;
    if (allowed) return this.drainPendingInboxes();
    for (const child of this.live) {
      if (child.controller && writeCapable(child.run)) this.stop(child.run.id);
    }
  }

  private assertCanDirect(assignment: SubagentAssignment): void {
    if (assignment.role && this.identity?.() === "developer") throw new Error("Hacker subagent roles require the hacker identity.");
    if (writeCapable(assignment)) this.assertImplementationAllowed();
  }

  private assignment(value: SubagentAssignment): SubagentAssignment {
    const mode = modeOf(value);
    if (mode !== "research" && mode !== "implement") throw new Error("mode must be research or implement");
    assignmentScopeCheck(value, mode);
    assignmentTextCheck(value);
    workerLimits(value);
    const hacker = parseHackerAssignment(value);
    this.assertCanDirect(value);
    return Object.freeze({
      title: value.title, prompt: value.prompt, context: value.context, cwd: value.cwd, provider: value.provider, model: value.model,
      ...(value.maxToolCalls !== undefined ? { maxToolCalls: value.maxToolCalls } : {}),
      ...(value.maxRuntimeMs !== undefined ? { maxRuntimeMs: value.maxRuntimeMs } : {}),
      ...(mode === "implement" ? { mode, scope: Object.freeze([...value.scope!]), ...implementOptions(value) } : {}),
      ...hacker,
    });
  }

  private assertAvailable(): void {
    if (!this.enabled) throw new Error("Subagent orchestration is disabled");
    if (this.workerContext.getStore()) throw new Error("Recursive subagent launches are forbidden");
  }

  private findLiveScopeConflict(assignment: SubagentAssignment, selfId?: string): string | undefined {
    for (const child of this.live) {
      const role = child.run.role;
      const claim = child.run.targetScope;
      if (child.run.id === selfId || !role || !claim) continue;
      const overlap = hackerScopeConflict({ role, targetScope: claim, ...(child.run.parentFindingIds ? { parentFindingIds: child.run.parentFindingIds } : {}) }, { role: assignment.role!, targetScope: assignment.targetScope!, ...(assignment.parentFindingIds ? { parentFindingIds: assignment.parentFindingIds } : {}) });
      if (overlap) return `Target scope overlaps running ${role} "${child.run.title}" (${child.run.id}) at ${overlap}. Give each child a disjoint targetScope.`;
    }
    return undefined;
  }

  private runningDuplicate(assignment: SubagentAssignment): Child | undefined {
    const key = fingerprint(this.parentSessionId, assignment);
    for (const [controller, attempt] of inFlight) {
      const child = this.children.get(attempt.id);
      if (attempt.fingerprint === key && child?.controller === controller && child.run.status === "running") return child;
    }
    return undefined;
  }

  private assertUnique(assignment: SubagentAssignment, selfId?: string): void {
    const key = fingerprint(this.parentSessionId, assignment);
    if ([...inFlight.values()].some((attempt) => attempt.fingerprint === key)) throw new Error("Duplicate active subagent assignment");
    if (!assignment.role || !assignment.targetScope) return;
    const conflict = this.findLiveScopeConflict(assignment, selfId);
    if (conflict) throw new SubagentAdmissionError(conflict);
  }

  private checkRoleCapacity(assignment: SubagentAssignment, selfId?: string): void {
    if (!assignment.role) return;
    try {
      this.leases.assertRoleCapacity(assignment.role, this.limit, assignment.targetScope, selfId);
    } catch (error) {
      throw new SubagentAdmissionError(error instanceof Error ? error.message : String(error));
    }
  }

  private orchestrationStoreFor(targetDir: string): OrchestrationStore {
    let store = this.stores.get(targetDir);
    if (!store) {
      store = new OrchestrationStore(targetDir);
      this.stores.set(targetDir, store);
    }
    return store;
  }

  orchestrationSummary(): OrchestrationSummary | undefined {
    const state = this.orchestrationState();
    const liveChildren = [...this.live].filter((child) => child.controller);
    const liveTesters = liveChildren.filter((child) => child.run.role === "hacker_tester").length;
    const active = this.activeReview();
    const pendingHacker = [...this.results.values()].filter((run) => run.role).length;
    if (!state && !liveChildren.length && !this.results.size) return undefined;
    return {
      phase: state?.phase ?? "testing",
      activeReviewKey: active ? `${active.id}:${active.attempt}` : undefined,
      queuedReviews: Math.max(0, pendingHacker - (active ? 1 : 0)),
      liveChildren: liveChildren.length,
      freeSlots: Math.max(0, this.limit - liveChildren.length),
      freeTesterSlots: Math.max(0, Math.min(this.limit - liveTesters, this.limit - liveChildren.length)),
      ...statePartitionCounts(state),
    };
  }

  get reviewedFindings(): OrchestrationState["findings"] {
    return this.findingSnapshot ??= [...this.stores].flatMap(([targetDir, store]) => {
      const state = this.ownedState(store);
      if (!state) return [];
      return state.findings.filter(entry => {
        const run = this.children.get(entry?.sourceChildId)?.run;
        return run?.role && run.targetDir && sameOrchestrationDir(run.targetDir, targetDir) && run.parentSessionId === this.parentSessionId;
      });
    });
  }

  private ownedState(store: OrchestrationStore): OrchestrationState | undefined {
    const state = store.loadState();
    if (!state || state.sessionId !== this.parentSessionId || !sameOrchestrationDir(state.targetDir, store.targetDir)) return undefined;
    return state;
  }

  orchestrationState(): OrchestrationState | undefined {
    let latest: OrchestrationState | undefined;
    for (const store of this.stores.values()) {
      const state = this.ownedState(store);
      if (state && (!latest || state.updatedAt > latest.updatedAt)) latest = state;
    }
    return latest;
  }

  knownIndexDirs(): readonly string[] {
    const dirs = new Set<string>();
    for (const { run } of this.children.values()) dirs.add(run.targetDir ?? run.cwd);
    return [...dirs];
  }

  private recordAgentIndex(child: Child): void {
    const { id, title, role, mode, targetDir, cwd } = child.run;
    try {
      new OrchestrationStore(targetDir ?? cwd).recordAgent({ id, title, role, mode });
    } catch (error) {
      this.reportStoreFailure(child, error);
    }
  }

  recordTurnEnd(reason: "exhaustive_no_findings" | "exhaustive_all_found" | "only_human_blockers" | "followup_on_existing_work"): void {
    if (reason === "followup_on_existing_work") return;
    const targetDir = this.orchestrationState()?.targetDir;
    if (!targetDir) return;
    const phase: OrchestrationPhase = reason === "only_human_blockers" ? "partial_blocked" : "complete";
    const next = this.updateState(targetDir, (state) => ({ ...state, phase }));
    if (next) this.writeEngagementSummary(this.orchestrationStoreFor(targetDir), next);
  }

  private stateStoreFor(childId: string): OrchestrationStore | undefined {
    const targetDir = this.children.get(childId)?.run.targetDir;
    return targetDir ? this.orchestrationStoreFor(targetDir) : undefined;
  }

  private initialState(targetDir: string, phase: OrchestrationPhase): OrchestrationState {
    return {
      schemaVersion: 1, sessionId: this.parentSessionId, targetDir, engagementType: engagementTypeAt(targetDir), phase,
      reconRevisions: 0, reviewerRounds: 0, coverageEpoch: 1, maxConcurrent: this.limit,
      partitions: [], reviewQueue: [], findings: [], capabilities: [], deadEnds: [], frontier: [], reviewerHistory: [], updatedAt: Date.now(),
    };
  }

  private stateForLaunch(targetDir: string, id: string, phase: OrchestrationPhase): OrchestrationState | undefined {
    const store = this.orchestrationStoreFor(targetDir);
    const existing = store.loadState();
    const local = existing && sameOrchestrationDir(existing.targetDir, targetDir);
    if (local && existing.sessionId === this.parentSessionId) return existing;
    if (local && this.children.has(id)) return undefined;
    const next: OrchestrationState = local
      ? { ...existing, sessionId: this.parentSessionId, targetDir, phase, reviewQueue: [], activeReviewKey: undefined, updatedAt: Date.now() }
      : this.initialState(targetDir, phase);
    try { store.saveState(next); } catch { }
    return next;
  }

  private updateState(targetDir: string, mutate: (state: OrchestrationState) => OrchestrationState): OrchestrationState | undefined {
    const store = this.orchestrationStoreFor(targetDir);
    const current = this.ownedState(store);
    if (!current) return undefined;
    const next = { ...mutate(current), updatedAt: Date.now() };
    try { store.saveState(next); } catch { }
    this.findingSnapshot = undefined;
    return next;
  }

  private trackRoleStart(run: SubagentRun): void {
    const role = run.role;
    if (!role || !run.targetDir) return;
    this.updateState(run.targetDir, (state) => ({
      ...state,
      phase: advancePhaseForRole(state.phase, role),
      partitions: partitionsOnStart(state, run),
    }));
  }

  private syncReviewEntry(run: SubagentRun, state: ReviewState, extra?: { startedReviewAt?: number; resolvedAt?: number }): OrchestrationStore | undefined {
    if (!run.targetDir) return undefined;
    const key = `${run.id}:${run.attempt}`;
    const next = this.updateState(run.targetDir, current => {
      const entry = buildReviewQueueEntry(run, current.reviewQueue.find(item => item.key === key), state, extra);
      const reviewQueue = mergeReviewQueue(current.reviewQueue, key, entry);
      const activeReviewKey = reviewNextActiveKey(current.activeReviewKey, key, state);
      return { ...current, reviewQueue, activeReviewKey };
    });
    const entry = next?.reviewQueue.find(item => item.key === key);
    if (!entry) return undefined;
    const store = this.orchestrationStoreFor(run.targetDir);
    try { store.appendReviewQueue(entry); } catch { }
    return store;
  }

  private updateReviewRun(id: string, attempt: number, patch: Partial<SubagentRun>, dropResult: boolean): SubagentRun | undefined {
    const key = `${id}:${attempt}`;
    const previous = this.settledAttempts.get(key);
    const child = this.children.get(id);
    const base = previous ?? (child?.run.attempt === attempt ? child.run : undefined);
    if (!base) return undefined;
    const run = this.snapshot({ ...base, ...patch });
    this.settledAttempts.set(key, run);
    if (dropResult) this.results.delete(key);
    else this.results.set(key, run);
    if (child?.run.attempt === attempt) {
      child.run = run;
      this.changed(child, true);
    } else {
      this.store?.saveAttempt?.(run);
    }
    return run;
  }

  activeReview(): SubagentRun | undefined {
    for (const run of this.results.values()) {
      if (run.role && run.reviewState === "in_review") return run;
    }
    const activeKey = this.orchestrationState()?.activeReviewKey;
    if (!activeKey) return undefined;
    return this.results.get(activeKey);
  }

  beginReview(id: string, attempt: number): SubagentRun | undefined {
    const current = this.results.get(`${id}:${attempt}`);
    if (!current || !current.role) return current;
    if (current.reviewState === "in_review") return current;
    if (this.activeReview()) return undefined;
    const run = this.updateReviewRun(id, attempt, { reviewState: "in_review" }, false);
    if (run) this.syncReviewEntry(run, "in_review", { startedReviewAt: Date.now() });
    return run;
  }

  advanceDeliveredReport(id: string, attempt: number, offset: number, length: number): void {
    const key = `${id}:${attempt}`;
    const previous = this.settledAttempts.get(key);
    if (!previous || previous.resultAcknowledged || !terminal(previous.status)) return;
    const receipt = acknowledgedDelivery(previous, offset, length);
    if (!receipt || receipt.deliveredReportChars === previous.deliveredReportChars) return;
    this.updateReviewRun(id, attempt, { deliveredReportChars: receipt.deliveredReportChars }, false);
  }

  markReviewFollowup(id: string, attempt: number): void {
    const tracked = this.settledAttempts.get(`${id}:${attempt}`);
    if (!tracked?.role || reviewClosedState(tracked.reviewState)) return;
    const run = this.updateReviewRun(id, attempt, { reviewState: "followup_sent", resultAcknowledged: true }, true);
    if (!run) return;
    const store = this.syncReviewEntry(run, "followup_sent", { resolvedAt: Date.now() });
    try { store?.appendEvent({ kind: "review_followup", childId: id, attempt }); } catch { }
  }

  completeReview(id: string, attempt: number, verdict: ReviewVerdict, note?: string, nextPhase?: OrchestrationPhase): OrchestrationState | undefined {
    const key = `${id}:${attempt}`;
    this.assertHere(id);
    const target = this.get(id, attempt);
    if (!target) throw new Error(`Unknown child attempt ${key} for reviewDone.`);
    if (!terminal(target.status)) throw new Error("Wait for the attempt to settle before completing its review.");
    if (!target.targetDir || !target.role) return undefined;
    const store = this.orchestrationStoreFor(target.targetDir);
    const state = this.ownedState(store);
    if (!state) throw new Error("The review belongs to a different orchestration session.");
    if (reviewClosedState(target.reviewState)) {
      const previous = state.reviewQueue.find(item => item.key === key);
      if (previous?.verdict === verdict) return state;
      throw new Error(`Review ${key} is already closed. Cannot apply another verdict.`);
    }
    fileVersions.begin();
    try {
      if (verdict === "accepted") this.mergeReviewedShard(store, target);
      return this.persistCompletedReview(store, target, key, verdict, note, nextPhase);
    } finally {
      fileVersions.end();
    }
  }

  private mergeReviewedShard(store: OrchestrationStore, run: SubagentRun): void {
    try {
      mergeShard({
        store, childId: run.id, attempt: run.attempt, sessionId: this.parentSessionId, rebuildSurfaces: run.role === "hacker_recon",
        noteWrite: (path) => noteMerge(run.title, path),
      });
    } catch (error) {
      const detail = sanitizeSubagentText(error instanceof Error ? error.message : String(error));
      try { store.appendEvent({ kind: "shard_merge_failed", childId: run.id, attempt: run.attempt, error: detail }); } catch { }
      throw new Error(`Review remains open because the merge failed: ${detail}`, { cause: error });
    } finally {
      this.findingSnapshot = undefined;
    }
  }

  private persistCompletedReview(store: OrchestrationStore, run: SubagentRun, key: string, verdict: ReviewVerdict, note: string | undefined, nextPhase: OrchestrationPhase | undefined): OrchestrationState {
    const state = this.ownedState(store);
    if (!state) throw new Error("The orchestration state changed during review. Review remains open.");
    const reviewState = verdict === "reject" ? "archived" : "accepted";
    const previous = state.reviewQueue.find(item => item.key === key);
    const entry = { ...buildReviewQueueEntry(run, previous, reviewState, { resolvedAt: Date.now() }), verdict };
    const next: OrchestrationState = {
      ...state, reviewQueue: mergeReviewQueue(state.reviewQueue, key, entry), activeReviewKey: reviewNextActiveKey(state.activeReviewKey, key, reviewState),
      phase: normalizePhaseAfter(nextPhase, verdict, state.phase), updatedAt: Date.now(),
    };
    store.saveState(next);
    this.findingSnapshot = undefined;
    this.updateReviewRun(run.id, run.attempt, { reviewState, resultAcknowledged: true }, true);
    try {
      store.appendReviewQueue(entry);
      store.appendEvent({ kind: "review_done", childId: run.id, attempt: run.attempt, verdict, note });
    } catch { }
    if (next.phase === "complete" || next.phase === "partial_blocked") this.writeEngagementSummary(store, next);
    this.drainPendingInboxes();
    return next;
  }

  writeEngagementSummary(store: OrchestrationStore, state: OrchestrationState): void {
    try {
      store.saveSummary(buildEngagementSummary({ state, runs: this.list(), cache: this.cacheObservations }));
    } catch {
    }
  }

  readDebrief(id: string, attempt: number): DebriefPayload | undefined {
    const debrief = this.stateStoreFor(id)?.readDebrief(id, attempt);
    return debrief ? cleanDebriefPayload(debrief, (value, max) => sanitizeSubagentText(value).slice(0, max)) : undefined;
  }

  private persistLeases(leases: readonly LeaseRecord[]): void {
    for (const store of this.stores.values()) {
      const scoped = leases.filter((lease) => !lease.targetDir || sameOrchestrationDir(lease.targetDir, store.targetDir));
      if (!scoped.length && !existsSync(store.leasesPath)) continue;
      if (!this.ownedState(store)) continue;
      try { store.saveLeases(scoped); } catch { }
    }
  }

  private leaseLane(partitions: OrchestrationState["partitions"] = [], scope: LeaseRecord["targetScope"]) {
    const ids = new Set(scope.surfaceIds.map(id => id.toLowerCase()));
    const partition = partitions.find(entry => entry.targetScope.surfaceIds.some(id => ids.has(id.toLowerCase())));
    return partition?.phaseLane ?? (scope.leaseMode === "disruptive" ? "disruptive_tail" : undefined);
  }

  private acquireLease(child: Child): void {
    const { role, targetScope, targetDir, parentFindingIds } = child.run;
    if (!role) return;
    const scope = targetScope ?? emptyTargetScope();
    const state = targetDir ? this.stateForLaunch(targetDir, child.run.id, ROLE_PHASE[role]) : undefined;
    const pendingPartitions = state?.partitions;
    const phaseLane = this.leaseLane(pendingPartitions, scope);
    try {
      this.leases.acquire(child.run.id, role, scope, { targetDir, phaseLane, pendingPartitions, parentFindingIds });
    } catch (error) {
      throw new SubagentAdmissionError(error instanceof Error ? error.message : String(error));
    }
  }

  private persistCheckpoint(child: Child): void {
    const { role, targetDir, id, attempt } = child.run;
    if (!role || !targetDir || !child.checkpoint) return;
    try {
      this.orchestrationStoreFor(targetDir).writeCheckpoint(id, attempt, child.checkpoint);
    } catch (error) {
      this.reportStoreFailure(child, error);
    }
  }

  private persistSettlement(child: Child): void {
    const { role, targetDir, id, attempt, report, debrief } = child.run;
    if (!role || !targetDir) return;
    try {
      const store = this.orchestrationStoreFor(targetDir);
      if (report) store.writeReport(id, attempt, report);
      if (debrief) store.writeDebrief(id, attempt, debrief);
    } catch (error) {
      this.reportStoreFailure(child, error);
    }
  }

  private reportStoreFailure(child: Child, error: unknown): void {
    const detail = sanitizeSubagentText(error instanceof Error ? error.message : String(error)).slice(0, 400);
    const text = `Orchestration store write failed: ${detail}`;
    if (child.run.events.at(-1)?.text === text) return;
    child.run = { ...child.run, events: this.boundEvents([...child.run.events, { kind: "notice", text, timestamp: Date.now(), sequence: (child.run.events.at(-1)?.sequence ?? 0) + 1 }]) };
  }

  private retainCheckpoint(child: Child, error: unknown): void {
    if (!child.checkpoint) return;
    if (rejectsSavedHistory(error)) return this.dropCheckpoint(child);
    if (child.run.role) return;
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

  private recordSettledOrchestration(run: SubagentRun): void {
    if (!run.role || !run.targetDir) return;
    const store = this.orchestrationStoreFor(run.targetDir);
    const reportPath = join(store.runDir(run.id), `report-a${run.attempt}.md`);
    this.updateState(run.targetDir, (state) => settledToState(state, run, reportPath));
    this.findingSnapshot = undefined;
  }

  private settledDebrief(run: SubagentRun, report: string | undefined, fallback: DebriefPayload | undefined): DebriefPayload | undefined {
    const store = run.targetDir ? this.orchestrationStoreFor(run.targetDir) : undefined;
    const fromDisk = run.targetDir ? store?.readDebrief(run.id, run.attempt) : undefined;
    const redact = (value: string, max: number): string => sanitizeSubagentText(value).slice(0, max);
    if (fromDisk) return cleanDebriefPayload(fromDisk, redact) ?? fallback;
    if (report) {
      const { unscopedNegatives: _ignored, ...parsed } = parseDebrief(report);
      return parsed;
    }
    return fallback;
  }

  private settledRunSnapshot(child: Child, controller: AbortController, outcome: string | SubagentPause | undefined, error: unknown, integration: SubagentIntegration | undefined): SubagentRun {
    try {
      const settled = controller.signal.aborted
        ? child.run.role
          ? abortedSettlement(child.run, outcome, abortReason(controller.signal))
          : { status: "stopped" as const, error: abortReason(controller.signal) }
        : workerSettlement(child.run, outcome, error);
      const base = { ...child.run, ...settled, integration, updatedAt: Date.now(), resultAcknowledged: settledPauseRequest(settled), deliveredReportChars: 0 };
      const debrief = base.role ? this.settledDebrief(base, base.report, base.debrief) : base.debrief;
      const withDebrief = debrief ? { ...base, debrief } : base;
      const reviewMeta = withDebrief.role && !settledPauseRequest(withDebrief) ? { reviewState: "queued" as const, reviewPriority: computeReviewPriority(withDebrief) } : {};
      return this.snapshot({ ...withDebrief, ...reviewMeta });
    } catch (failure) {
      return this.snapshot({
        ...child.run, updatedAt: Date.now(), status: "error", report: undefined,
        error: failure instanceof Error ? failure.message : "Worker report could not be retained",
      });
    }
  }

  private dropCheckpoint(child: Child): void {
    child.checkpoint = undefined;
    const run = child.run;
    const recovery = run.events.length || run.lastKnownSummary || run.compaction ? "history" : "fresh";
    child.run = this.snapshot({ ...run, recovery });
    const key = `${run.id}:${run.attempt}`;
    this.settledAttempts.set(key, child.run);
    if (this.results.has(key)) this.results.set(key, child.run);
  }

  get mainFileGuard(): FileGuard {
    return this.mainGuard ??= new FileGuard("the main agent", fileVersions);
  }

  get hasActiveWriters(): boolean {
    for (const child of this.live) {
      if (writeCapable(child.run)) return true;
    }
    return false;
  }

  sharedWorkspaceRoot(path: string): string | undefined {
    for (const child of this.live) {
      const workspace = child.run.workspace;
      if (modeOf(child.run) !== "implement" || workspace?.isolation !== "shared") continue;
      if (scopeWithin([path], workspace.source)) return workspace.source;
    }
    return undefined;
  }

  get hasSharedWriters(): boolean {
    for (const child of this.live) {
      if (modeOf(child.run) === "implement" && isolationOf(child.run) === "shared") return true;
    }
    return false;
  }

  private assertCapacity(additional: number): void {
    if (this.live.size + additional <= this.limit) return;
    throw new SubagentAdmissionError(`Concurrent subagent limit: ${this.limit}. Wait for capacity instead of retrying.`);
  }

  private holdsScope(child: Child): boolean {
    return child.run.mode === "implement" && (Boolean(child.controller) || subagentAwaitsIntegration(child.run));
  }

  private claimId(id: string): string {
    return claimOwnerId({ session: this.parentSessionId, id });
  }

  private assertScopeAvailable(assignment: SubagentAssignment, id: string, run?: SubagentRun, held = false): Child["reservation"] {
    return claimRegistry.reserve({ session: this.parentSessionId, id, title: assignment.title }, {
      root: claimRootOf(run ?? assignment), scope: assignment.scope ?? [], sharedFiles: assignment.sharedFiles ?? [],
      claims: run?.claims ?? [], fixed: assignment.fixedScope === true, isolation: run?.workspace?.isolation ?? assignment.isolation ?? "shared", held,
    });
  }

  private settleClaims(child: Child): void {
    const tracked = this.children.get(child.run.id) === child;
    if (this.disposed || !tracked || !this.holdsScope(child)) {
      void claimRegistry.release(this.claimId(child.run.id));
      return;
    }
    void this.assertScopeAvailable(child.assignment, child.run.id, child.run, true)?.catch(() => undefined);
  }

  private claimPorts(child: Child): ClaimPorts {
    const owner = this.claimId(child.run.id);
    return {
      check: (paths, tool) => claimRegistry.check(owner, paths, tool),
      grant: async (paths, tool) => {
        const decision = await claimRegistry.grant(owner, paths, tool);
        if (decision.ok && decision.note) {
          child.run = this.snapshot({ ...child.run, claims: claimRegistry.claims(owner), updatedAt: Date.now() });
          this.changed(child, true);
        }
        return decision;
      },
      ownerOf: (path, includeDescendants = false) => claimRegistry.ownerOf(path, { includeDescendants, sharedModeOnly: false, except: owner }),
    };
  }

  private watchReservation(child: Child, controller: AbortController, emit: Parameters<SubagentWorker>[0]["emit"]): void {
    void this.awaitReservation(child, controller, emit).catch(() => undefined);
  }

  private async awaitReservation(child: Child, controller: AbortController, emit: Parameters<SubagentWorker>[0]["emit"]): Promise<void> {
    const reservation = child.reservation;
    child.reservation = undefined;
    if (!reservation) return;
    const { dropped } = await raceAbort(reservation, controller.signal).catch((error: unknown) => {
      if (child.controller === controller) controller.abort(error);
      throw error;
    });
    if (dropped.length && child.controller === controller) {
      child.run = this.snapshot({ ...child.run, claims: claimRegistry.claims(this.claimId(child.run.id)), updatedAt: Date.now() });
      this.changed(child, true);
      this.reportDroppedClaims(dropped, emit);
    }
  }

  private reserveWorkspace(child: Child): void {
    const run = { ...child.run, claims: claimRegistry.claims(this.claimId(child.run.id)) };
    child.reservation = this.assertScopeAvailable(child.assignment, run.id, run);
  }

  private reportDroppedClaims(dropped: readonly string[], emit: Parameters<SubagentWorker>[0]["emit"]): void {
    if (!dropped.length) return;
    const byOwner = new Map<string, string[]>();
    for (const path of dropped) {
      const title = claimRegistry.ownerOf(path, { includeDescendants: false, sharedModeOnly: false })?.title ?? "another subagent";
      byOwner.set(title, [...byOwner.get(title) ?? [], path]);
    }
    const lost = [...byOwner].map(([title, paths]) => `${paths.join(", ")} (owned by "${title}")`);
    emit({ kind: "notice", text: `Claims no longer available: ${lost.join("; ")}.` });
  }

  ownerOf(path: string, includeDescendants = false): Pick<SubagentRun, "id" | "title" | "role"> | undefined {
    for (const child of this.live) {
      if (child.run.role !== undefined && ownsHackerPath(child.run, path, includeDescendants)) return this.snapshot(child.run);
    }
    return claimRegistry.ownerOf(path, { includeDescendants, sharedModeOnly: true });
  }

  private siblings(self: string): readonly SubagentSibling[] {
    return [...this.live]
      .filter((child) => child.run.id !== self)
      .map((child) => ({
        id: child.run.id, title: child.run.title, mode: modeOf(child.run), scope: child.run.scope ?? [],
        ...(child.run.role ? { role: child.run.role } : {}),
        ...(child.run.targetScope ? { targetScope: child.run.targetScope } : {}),
      }));
  }

  private assertLaunchModels(): void {
    if (subagentModelChainBlocked()) {
      throw new Error("All configured subagent models are disabled; enable one in /orchestrator models or reset the chain");
    }
  }

  private startAssigned(assignment: SubagentAssignment, id: string, reservation: Child["reservation"]): SubagentRun {
    const now = Date.now();
    this.newestCreatedAt = Math.max(now, this.newestCreatedAt + 1);
    const child: Child = { assignment, activity: [], reservation, run: { ...assignment, id, parentSessionId: this.parentSessionId, attempt: 1, status: "running", recovery: "fresh", createdAt: this.newestCreatedAt, startedAt: now, updatedAt: now, events: [] } };
    try {
      this.acquireLease(child);
      this.trackRoleStart(child.run);
      this.children.set(child.run.id, child);
      this.launch(child);
      return this.snapshot(child.run);
    } catch (error) {
      this.children.delete(child.run.id);
      this.leases.release(child.run.id);
      void reservation?.catch(() => undefined);
      void claimRegistry.release(this.claimId(id));
      throw error;
    }
  }

  start(value: SubagentAssignment): SubagentRun {
    this.assertAvailable();
    const assignment = this.assignment(value);
    const running = this.runningDuplicate(assignment);
    if (running) return this.snapshot(running.run);
    assertIsolationAvailable(assignment);
    this.assertUnique(assignment);
    this.checkRoleCapacity(assignment);
    this.assertCapacity(1);
    this.assertLaunchModels();
    const id = randomUUID();
    return this.startAssigned(assignment, id, this.assertScopeAvailable(assignment, id));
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

  generationFor(id: string): GenerationProgress | undefined {
    return this.children.get(id)?.generation;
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
    if (!previous || previous.resultAcknowledged || !terminal(previous.status)) return;
    const receipt = acknowledgedDelivery(previous, offset, length);
    if (!receipt) return;
    this.updateReviewRun(id, attempt, receipt, receipt.resultAcknowledged);
  }

  requeueResult(id: string, attempt: number): void {
    const key = `${id}:${attempt}`;
    const previous = this.settledAttempts.get(key);
    if (!previous || reviewClosedState(previous.reviewState)) return;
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
    child.generation = undefined;
    if (child.controller) child.routeChange = chosenRoute;
    return this.configure(child, { chosenRoute, activeProvider: provider, activeModel: model });
  }

  chooseThinking(id: string, chosenThinking: ReasoningPreference): SubagentRun {
    return this.configure(this.child(id), { chosenThinking });
  }

  requestCompaction(id: string): SubagentRun {
    const child = this.child(id);
    if (child.controller) child.compactionRequested = true;
    else this.compactIdle(child);
    return this.snapshot(child.run);
  }

  private compactIdle(child: Child): void {
    child.compactionRequested = false;
    if (child.run.compaction?.attempt === child.run.attempt && !child.run.compaction.duringTurn) return;
    this.reloadCheckpoint(child, false);
    const { checkpoint, compaction } = compactCheckpoint(child.run, child.checkpoint);
    child.checkpoint = checkpoint;
    child.run = this.snapshot({ ...child.run, compaction, contextTokens: compaction.afterTokens });
    this.persistCheckpoint(child);
    this.changed(child, true);
    this.publish(child, { type: "compacted", summary: compaction.summary, beforeTokens: compaction.beforeTokens, afterTokens: compaction.afterTokens });
  }

  private configure(child: Child, choices: Partial<SubagentRun>): SubagentRun {
    child.run = this.snapshot({ ...child.run, ...choices });
    this.changed(child, true);
    return child.run;
  }

  send(id: string, draft: SubagentMessageDraft): SubagentRun {
    this.assertAvailable();
    this.assertHere(id);
    const child = this.child(id);
    this.assertCanDirect(child.assignment);
    const inbox = enqueueMessage(child.run.inbox, messageToSubagent(draft));
    if (child.controller || child.integrating) {
      child.held = false;
      child.run = { ...child.run, inbox, updatedAt: Date.now() };
      this.changed(child, true);
      return this.snapshot(child.run);
    }
    try {
      return this.begin(child, { inbox });
    } catch (error) {
      if (!(error instanceof SubagentAdmissionError)) throw error;
      return this.deferInbox(child, inbox);
    }
  }

  private deferInbox(child: Child, inbox: readonly SubagentMessage[]): SubagentRun {
    const queuedAt = child.run.queuedAt ?? Math.max(Date.now(), this.latestQueuedAt + 1);
    this.latestQueuedAt = Math.max(this.latestQueuedAt, queuedAt);
    child.held = false;
    child.run = this.snapshot({ ...child.run, inbox, queuedAt, updatedAt: Date.now() });
    this.changed(child, true);
    return this.snapshot(child.run);
  }

  withdraw(id: string, messageId: string): SubagentMessage | undefined {
    const child = this.children.get(id);
    const message = child?.run.inbox?.find((candidate) => candidate.id === messageId);
    if (!child || !message) return undefined;
    const inbox = child.run.inbox!.filter((candidate) => candidate !== message);
    child.run = this.snapshot({ ...child.run, inbox, updatedAt: Date.now() });
    this.changed(child, true);
    this.checkWaiters();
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
    this.assertHere(id);
    const child = this.child(id, attempt);
    if (child.run.status === "paused") return this.snapshot(child.run);
    if (!child.controller || child.run.status !== "running" || child.integrating || child.checkpoint?.finished) {
      throw new Error("Only a running attempt can be paused.");
    }
    child.held = true;
    child.pauser?.abort();
    return this.snapshot(child.run);
  }

  stop(id: string, attempt?: number, by: StopSource = "main"): SubagentStopOutcome {
    this.assertHere(id);
    const child = this.child(id, attempt);
    const reason = STOP_REASON[by];
    if (child.run.queuedAt !== undefined) this.clearQueuedInbox(child);
    if (child.run.status === "paused") {
      this.stopPausedChild(child, reason);
      return "stopped";
    }
    if (child.integrating) return "integrating";
    if (!child.controller || child.run.status !== "running") return "idle";
    child.run = { ...child.run, status: "stopping", updatedAt: Date.now(), inbox: undefined, error: reason };
    child.controller.abort(new Error(reason));
    this.changed(child, true);
    return "stopping";
  }

  stopAll(): number {
    this.drainSuspended = true;
    const children = [...this.children.values()];
    for (const child of children) if (child.run.queuedAt !== undefined) this.clearQueuedInbox(child);
    const running = children.filter((child) => child.run.status === "running");
    return running.filter((child) => this.stop(child.run.id, child.run.attempt) === "stopping").length;
  }

  resumeDraining(): void {
    if (!this.drainSuspended) return;
    this.drainSuspended = false;
    this.drainPendingInboxes();
  }

  private clearQueuedInbox(child: Child): void {
    child.run = this.snapshot({ ...child.run, inbox: undefined, queuedAt: undefined, updatedAt: Date.now() });
    this.changed(child, true);
    this.checkWaiters();
  }

  private stopPausedChild(child: Child, reason: string): void {
    if (!child.run.role) {
      this.stopDevPausedChild(child, reason);
      return;
    }
    const { id, attempt } = child.run;
    const key = `${id}:${attempt}`;
    const undelivered = Boolean(child.run.report ?? child.run.lastKnownSummary) && !child.run.resultAcknowledged;
    child.run = this.snapshot({
      ...child.run, status: "stopped", updatedAt: Date.now(), inbox: undefined, resultAcknowledged: !undelivered,
      deliveredReportChars: 0, error: reason, reviewState: undelivered ? "queued" : "archived",
    });
    this.settledAttempts.set(key, child.run);
    if (undelivered) this.results.set(key, child.run);
    else this.results.delete(key);
    this.syncReviewEntry(child.run, undelivered ? "queued" : "archived", undelivered ? {} : { resolvedAt: Date.now() });
    this.leases.release(id);
    this.changed(child, true);
    this.drainPendingInboxes();
  }

  private stopDevPausedChild(child: Child, reason: string): void {
    const key = `${child.run.id}:${child.run.attempt}`;
    child.run = this.snapshot({ ...child.run, status: "stopped", updatedAt: Date.now(), inbox: undefined, resultAcknowledged: true, deliveredReportChars: 0, error: reason });
    this.settledAttempts.set(key, child.run);
    this.results.delete(key);
    this.changed(child, true);
  }

  restart(id: string, value?: SubagentFollowup, options: { attempt?: number | undefined; fresh?: boolean } = {}): SubagentRun {
    this.assertAvailable();
    this.assertHere(id);
    const child = this.child(id, options.attempt);
    this.assertCanDirect(child.assignment);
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
    this.assertUnique(child.assignment, child.run.id);
    this.checkRoleCapacity(child.assignment, child.run.id);
    this.assertCapacity(1);
    if (!child.run.chosenRoute) this.assertLaunchModels();
    this.acquireLease(child);
    try {
      child.reservation = this.assertScopeAvailable(child.assignment, child.run.id, child.run);
      this.reloadCheckpoint(child, fresh);
      const workspace = this.restartWorkspace(child.run, fresh);
      return this.startNextAttempt(child, workspace, fresh, followup, drained?.unread ?? inbox);
    } catch (error) {
      this.leases.release(child.run.id);
      child.reservation = undefined;
      this.settleClaims(child);
      throw error;
    }
  }

  private reloadCheckpoint(child: Child, fresh: boolean): void {
    const { role, targetDir, id, attempt } = child.run;
    if (fresh || child.checkpoint || !role || !targetDir) return;
    try {
      child.checkpoint = this.orchestrationStoreFor(targetDir).readCheckpoint(id, attempt);
    } catch {
      child.checkpoint = undefined;
    }
  }

  private readyInbox(child: Child): readonly SubagentMessage[] | undefined {
    if (!this.enabled || child.held || child.controller || child.integrating) return undefined;
    return child.run.inbox?.length ? child.run.inbox : undefined;
  }

  private deliverInbox(child: Child): void {
    const inbox = this.readyInbox(child);
    if (inbox && child.run.queuedAt === undefined) this.deferInbox(child, inbox);
  }

  private tryQueuedAttempt(child: Child): void {
    const inbox = this.readyInbox(child);
    if (!inbox) return;
    if (!this.canImplement && writeCapable(child.run)) return;
    if (child.run.role && this.identity && (!this.hackerCapacity || this.identity() !== "hacker")) return;
    try {
      this.begin(child, { inbox });
    } catch (error) {
      if (error instanceof SubagentAdmissionError) return;
      child.run = this.snapshot({ ...child.run, queuedAt: undefined });
      this.changed(child, true);
      this.reportUndelivered(child, error);
      this.checkWaiters();
    }
  }

  private drainPendingInboxes(): void {
    if (this.drainSuspended || this.drainingInboxes || !this.enabled || this.live.size >= this.limit) return;
    this.drainingInboxes = true;
    try {
      const pending = [...this.children.values()].filter(child => child.run.queuedAt !== undefined);
      pending.sort((a, b) => a.run.queuedAt! - b.run.queuedAt!);
      for (const child of pending) {
        if (!this.enabled || this.live.size >= this.limit) break;
        if (child.run.queuedAt !== undefined) this.tryQueuedAttempt(child);
      }
    } finally {
      this.drainingInboxes = false;
    }
  }

  private reportUndelivered(child: Child, error: unknown): void {
    if ((child.run.outbox?.length ?? 0) >= MAILBOX_LIMITS.unread) return;
    const reason = excerpt(sanitizeSubagentText(error instanceof Error ? error.message : String(error)), UNDELIVERED_REASON_CHARS);
    this.postToMain(child, `Not delivered: a queued message could not start a new attempt. ${reason} Send it again with subagent.send once resolved.`);
  }

  private postToMain(child: Child, text: string, priority?: SubagentMessagePriority): void {
    child.run = { ...child.run, outbox: enqueueMessage(child.run.outbox, messageToMain(text, priority)), updatedAt: Date.now() };
    this.checkWaiters();
    this.changed(child, true);
  }

  private archiveAttempt(run: SubagentRun): SubagentRun {
    const key = `${run.id}:${run.attempt}`;
    const previous = this.snapshot({ ...run, inbox: undefined, queuedAt: undefined,
      ...(run.status === "paused" ? { resultAcknowledged: true, deliveredReportChars: 0 } : {}) });
    this.store?.saveAttempt?.(previous);
    this.settledAttempts.set(key, previous);
    if (run.status === "paused") this.results.delete(key);
    else if (this.results.has(key)) this.results.set(key, previous);
    return previous;
  }

  private nextAttemptHistory(child: Child, previous: SubagentRun, fresh: boolean, followup: SubagentFollowup | undefined, now: number) {
    if (fresh) return { events: [], followup: undefined, lastKnownSummary: undefined };
    return { events: this.restartEvents(previous, now, followup), followup: this.nextFollowup(previous, followup), lastKnownSummary: previous.lastKnownSummary };
  }

  private trackReconFollowup(run: SubagentRun, followup: SubagentFollowup | undefined): void {
    if (run.role !== "hacker_recon" || !run.targetDir || !followup?.prompt) return;
    this.updateState(run.targetDir, (state) => ({ ...state, reconRevisions: state.reconRevisions + 1 }));
  }

  private startNextAttempt(child: Child, workspace: SubagentWorkspace | undefined, fresh: boolean, followup: SubagentFollowup | undefined, unread: readonly SubagentMessage[]): SubagentRun {
    this.releaseSupersededReview(child.run);
    const previous = this.archiveAttempt(child.run);
    const sameWorkspace = workspace?.checkout === previous.workspace?.checkout && workspace?.base === previous.workspace?.base;
    child.checkpoint = fresh || !sameWorkspace ? undefined : resumableCheckpoint(child.checkpoint, this.identity?.() ?? DEFAULT_IDENTITY, followup);
    child.touched = undefined;
    const now = Date.now();
    const history = this.nextAttemptHistory(child, previous, fresh, followup, now);
    const recovery = child.checkpoint ? "exact" : history.events.length ? "history" : "fresh";
    child.run = { ...previous, ...child.assignment, ...history, attempt: previous.attempt + 1, status: "running", recovery, workspace, pause: undefined,
      startedAt: now, updatedAt: now, toolActivity: [], report: undefined, debrief: undefined, reviewState: undefined, integration: undefined, error: undefined,
      queuedAt: undefined, inbox: unread.length ? unread : undefined, compaction: fresh ? undefined : previous.compaction,
      resultAcknowledged: false, deliveredReportChars: 0, contextTokens: child.checkpoint ? previous.contextTokens : undefined, activeProvider: undefined, activeModel: undefined };
    this.trackRoleStart(child.run);
    this.trackReconFollowup(child.run, followup);
    this.recordFollowup(child, followup, now);
    this.launch(child, followup);
    return this.snapshot(child.run);
  }

  private releaseSupersededReview(run: SubagentRun): void {
    if (!run.role || run.reviewState !== "in_review") return;
    const updated = this.updateReviewRun(run.id, run.attempt, { reviewState: "queued" }, false);
    if (updated) this.syncReviewEntry(updated, "queued");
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

  private workerHooks(child: Child, controller: AbortController): Pick<Parameters<SubagentWorker>[0], "emit" | "observe" | "takeMessages" | "takeRoute" | "takeCompaction" | "chosenThinking" | "mainThinking" | "sendToMain" | "noteRoute" | "noteContextTokens" | "saveSummary" | "saveCheckpoint"> {
    return {
      observe: (event) => { if (this.isCurrent(child, controller)) this.publish(child, event); },
      chosenThinking: () => child.run.chosenThinking,
      mainThinking: () => this.mainThinking?.(),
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
      sendToMain: (text, priority) => {
        if (!this.isCurrent(child, controller)) return;
        if ((child.sent ?? 0) >= MAILBOX_LIMITS.sentPerAttempt) throw new Error("Message limit reached for this attempt. Put the rest in your report.");
        this.postToMain(child, text, priority);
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
        child.generation = undefined;
        child.run = this.snapshot({ ...child.run, activeProvider: route.provider, activeModel: route.model, updatedAt: Date.now() });
        this.changed(child, true);
      },
      noteContextTokens: (tokens) => {
        if (!this.isCurrent(child, controller) || child.run.contextTokens === tokens) return;
        child.run = { ...child.run, contextTokens: tokens };
        this.changed(child);
      },
      ...this.settlementHooks(child, controller),
    };
  }

  private settlementHooks(child: Child, controller: AbortController) {
    return {
      saveSummary: (report: string) => {
        if (!this.isCurrent(child, controller)) return;
        const status = subagentReportStatus(report, modeOf(child.run), child.run.role);
        if (!status) throw new Error("Worker returned an invalid summary");
        child.run = this.snapshot({ ...child.run, lastKnownSummary: { attempt: child.run.attempt, status, report } });
        this.changed(child, true);
      },
      saveCheckpoint: (checkpoint: SubagentCheckpoint) => {
        if (!this.isCurrent(child, controller)) return;
        child.checkpoint = this.worker === defaultWorker ? checkpoint : structuredClone(checkpoint);
        this.persistCheckpoint(child);
        if (child.run.recovery === "exact") return;
        child.run = { ...child.run, recovery: "exact" };
        this.changed(child);
      },
    };
  }

  private workerPrompts(child: Child, signal: AbortSignal): Pick<SubagentWorkerInput, "askUser" | "acquirePrompt" | "authorize" | "requestSecret"> {
    const number = [...this.children.keys()].indexOf(child.run.id) + 1;
    const requester = { number, title: child.run.title };
    const origin = (operation?: AbortSignal) => ({ requester, signal: operation ? AbortSignal.any([signal, operation]) : signal });
    const ask = this.askUser;
    const authorize = this.authorize;
    const developer = this.identity?.() === "developer" && !child.run.role;
    const secret = developer && modeOf(child.run) === "implement" ? this.requestSecret : undefined;
    return {
      acquirePrompt: this.acquirePrompt,
      authorize: authorize && ((call, decision, context) => authorize(call, decision, origin(context?.signal))),
      requestSecret: secret && (request => secret({ ...request, ...origin(request.signal) })),
      askUser: ask && (request => ask({ ...request, ...origin(request.signal) })),
    };
  }

  private async prepareImplementRun(child: Child, controller: AbortController, emit: Parameters<SubagentWorker>[0]["emit"]) {
    if (child.reservation) await this.awaitReservation(child, controller, emit);
    const priorIsolation = isolationOf(child.run);
    const priorClaimRoot = fileKey(claimRootOf(child.run));
    const workspace = await this.ensureWorkspace(child, controller, emit);
    if (workspace.isolation !== priorIsolation || fileKey(workspace.source) !== priorClaimRoot) {
      this.reserveWorkspace(child);
      if (child.reservation) await this.awaitReservation(child, controller, emit);
    }
    const journal = workspace.isolation === "shared" ? await this.openJournal(child) : undefined;
    return { workspace, journal };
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
    const writer = writeCapable(child.run);
    inFlight.set(controller, { fingerprint: fingerprint(this.parentSessionId, child.assignment), id });
    this.publish(child, attemptStarted(child.run, followup));
    this.recordAgentIndex(child);
    this.changed(child, true);
    if (writer) fileVersions.begin();
    if (!implement) this.watchReservation(child, controller, hooks.emit);
    void Promise.resolve().then(async () => {
      controller.signal.throwIfAborted();
      const { workspace, journal } = implement ? await this.prepareImplementRun(child, controller, hooks.emit) : { workspace: undefined, journal: undefined };
      controller.signal.throwIfAborted();
      return this.workerContext.run(true, () => this.worker({
        ...hooks, run: this.snapshot(child.run), identity: this.identity?.(), signal: controller.signal, followup, modelChain,
        ...(this.mcp ? { mcp: this.mcp } : {}),
        engagementPolicy: this.engagementPolicy?.(),
        ...(writer ? { fileGuard: new FileGuard(writerName(child.run), fileVersions, journal) } : {}),
        ...(implement ? { claims: this.claimPorts(child) } : {}),
        ...(journal ? { journal } : {}),
        contextLimitTokens: () => child.run.contextLimitTokens,
        pause: pauser.signal,
        ...this.workerPrompts(child, AbortSignal.any([controller.signal, pauser.signal])),
        ...(workspace ? { workspace, siblings: () => this.siblings(id),
          recordMutation: (path: string) => { if (child.controller === controller) (child.touched ??= new Set()).add(path); },
        } : child.run.role ? { siblings: () => this.siblings(id) } : {}),
        recordOperationUsage: (snapshot) => { if (!this.disposed) this.onOperationUsage?.(snapshot, id); },
        recordPromptCache: (observation) => {
          if (!this.isCurrent(child, controller)) return;
          const store = this.stateStoreFor(id);
          const phase = store && this.ownedState(store)?.phase;
          this.cacheObservations.push(phase ? { ...observation, phase } : observation);
        },
        checkpoint: this.worker === defaultWorker ? child.checkpoint : structuredClone(child.checkpoint),
      }));
    }).then(
      async (outcome) => this.settle(child, controller, outcome, undefined, implement ? await this.finishWorkspace(child, controller, outcome) : undefined),
      async (error: unknown) => this.settle(child, controller, undefined, error, implement ? await this.finishWorkspace(child, controller) : undefined),
    ).finally(() => {
      if (writer) fileVersions.end();
      if (!child.controller || child.controller === controller) this.settleClaims(child);
    });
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
    if (existing && await this.workspaces.available(existing)) {
      await this.workspaces.lease?.(existing, child.run.parentSessionId).catch(() => undefined);
      return existing;
    }
    const { dropped, ...workspace } = await this.workspaces.prepare({ id: child.run.id, cwd: child.run.cwd, session: child.run.parentSessionId, isolation: isolationOf(child.run), signal: controller.signal });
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
      ? `Isolated worktree ready at ${workspace.checkout}; changes merge back into ${workspace.source} when the assignment completes.${droppedLinks(dropped)}`
      : `Working directly in ${workspace.source}; other agents may edit this tree at the same time, and files they own are refused.` });
    return workspace;
  }

  private async finishWorkspace(child: Child, controller: AbortController, report?: string | SubagentPause): Promise<SubagentIntegration | undefined> {
    const workspace = child.run.workspace;
    if (!workspace) return undefined;
    if (workspace.isolation === "shared") return this.directIntegration(child, workspace);
    const completed = typeof report === "string" && subagentReportStatus(report, "implement") === "completed";
    return this.serialize(async () => {
      if (this.children.get(child.run.id) !== child) return undefined;
      const apply = completed && this.isCurrent(child, controller);
      child.integrating = apply;
      try {
        return await this.integrateCheckout(child.run, workspace, { hold: !apply });
      } catch (error) {
        const failed: SubagentIntegration = Object.freeze({ status: "failed", files: Object.freeze([]),
          detail: sanitizeSubagentText(error instanceof Error ? error.message : String(error)).slice(0, 1024) });
        await this.syncCheckoutPatch(child.run, workspace, failed);
        return failed;
      }
    });
  }

  private journalDirectory(id: string): string | undefined {
    try {
      return this.store?.journalDirectory?.(this.parentSessionId, id);
    } catch {
      return undefined;
    }
  }

  private async openJournal(child: Child): Promise<ChangeJournal | undefined> {
    const directory = this.journalDirectory(child.run.id);
    const root = child.run.workspace?.source;
    if (!directory || !root) return undefined;
    child.journal = await ChangeJournal.open(directory, root).catch(() => undefined);
    return child.journal;
  }

  private async directIntegration(child: Child, workspace: SubagentWorkspace): Promise<SubagentIntegration> {
    const { journal } = child;
    if (!journal) {
      return Object.freeze({ status: "direct", files: Object.freeze([...(child.touched ?? [])].sort().map((path) => ({
        path: relative(workspace.source, path).split(sep).join("/") || path, change: "modified" as const,
      }))) });
    }
    const { patch, truncated } = await journal.patch(PATCH_CHARS).catch(() => ({ patch: "", truncated: false }));
    void this.pruneJournals(child.run.id);
    return Object.freeze({ status: "direct", files: journal.changes(), ...(patch ? { patch } : {}), ...(truncated ? { patchTruncated: true } : {}) });
  }

  private async pruneJournals(id: string): Promise<void> {
    const directory = this.journalDirectory(id);
    if (!directory) return;
    const settled = [...this.children.values()].filter((child) => !child.controller && child.run.id !== id)
      .sort((left, right) => left.run.updatedAt - right.run.updatedAt).map((child) => child.run.id);
    await pruneJournals(dirname(directory), [...settled, id]).catch(() => undefined);
  }

  private async integrateCheckout(run: SubagentRun, workspace: SubagentWorkspace, mode: { readonly hold?: boolean; readonly force?: boolean; readonly markers?: boolean; readonly pending?: readonly string[] | undefined }): Promise<SubagentIntegration> {
    await this.workspaces.lease?.(workspace, run.parentSessionId).catch(() => undefined);
    const patch = this.patchPath(run);
    const scope = run.scope && [...run.scope, ...run.claims ?? [], ...run.sharedFiles ?? []];
    const integration = await this.workspaces.integrate(workspace, { label: `subagent:${run.title}`, scope, patch, ...mode });
    for (const { path } of mergedFiles(integration)) noteMerge(run.title, resolve(workspace.source, path));
    await this.syncCheckoutPatch(run, workspace, integration);
    return this.cleanupIntegratedWorkspace(workspace, integration);
  }

  private patchPath(run: SubagentRun): string | undefined {
    try {
      return this.store?.patchPath?.(run.parentSessionId, run.id);
    } catch {
      return undefined;
    }
  }

  private async syncCheckoutPatch(run: SubagentRun, workspace: SubagentWorkspace, integration: SubagentIntegration): Promise<void> {
    const patch = this.patchPath(run);
    if (patch) await this.workspaces.syncPatch?.(workspace, integration, patch).catch(() => undefined);
  }

  private async cleanupIntegratedWorkspace(workspace: SubagentWorkspace, integration: SubagentIntegration): Promise<SubagentIntegration> {
    if (integration.status !== "applied" && integration.status !== "none") return integration;
    try {
      await this.workspaces.remove(workspace);
      return integration;
    } catch (error) {
      const outcome = integration.status === "applied" ? "Applied." : "No changes.";
      return Object.freeze({ ...integration, detail: `${outcome} ${sanitizeSubagentText(error instanceof Error ? error.message : String(error)).slice(0, 1024)}` });
    }
  }

  private assertImplementationAllowed(): void {
    if (!this.canImplement) throw new Error("Switch to agent mode to direct or integrate implementation work.");
  }

  async integrate(id: string, action: SubagentIntegrateAction, attempt?: number, options: { readonly markers?: boolean } = {}): Promise<SubagentRun> {
    if (this.disposed) throw new Error("Subagent manager is disposed");
    this.assertImplementationAllowed();
    this.assertHere(id);
    const child = this.child(id, attempt);
    if (child.controller || child.integrating) throw new Error("Wait for the subagent and any integration to settle before integrating its changes");
    const workspace = child.run.workspace;
    if (!workspace) throw new Error("This subagent has no isolated changes to integrate");
    if (action === "rebase") return this.rebase(child, workspace);
    assertIntegrable(workspace, child.run.integration, action);
    const run = child.run;
    child.integrating = true;
    this.live.add(child);
    fileVersions.begin();
    try {
      return await this.serialize(async () => {
        if (this.disposed || this.children.get(id) !== child) throw new Error("Subagent changed before integration");
        this.assertImplementationAllowed();
        const integration = workspace.isolation === "shared" ? await this.resolveShared(child, action) : await this.resolveWorkspace(workspace, run, action, options.markers === true);
        if (this.children.get(id) !== child) throw new Error("Subagent changed while integrating");
        child.run = this.snapshot({ ...child.run, integration, updatedAt: Date.now() });
        const key = `${id}:${run.attempt}`;
        this.settledAttempts.set(key, child.run);
        if (this.results.has(key)) this.results.set(key, child.run);
        this.changed(child, true);
        return child.run;
      });
    } finally {
      fileVersions.end();
      child.integrating = false;
      this.live.delete(child);
      this.settleClaims(child);
      this.deliverInbox(child);
      this.drainPendingInboxes();
    }
  }

  private async resolveShared(child: Child, action: "apply" | "discard"): Promise<SubagentIntegration> {
    const journal = await this.openJournal(child);
    if (!journal?.recorded) throw new Error("This run has no change journal; nothing to revert.");
    if (journal.pruned) throw new Error("This run's change journal was pruned to save space; nothing to revert.");
    const label = `${child.run.title} (revert)`;
    if (action === "discard") return discardedIntegration(journal, await journal.revert(label));
    if (!journal.restorable) throw new Error("Nothing to restore: the discard changed no files.");
    const { restored, kept } = await journal.restore(label);
    const { patch, truncated } = await journal.patch(PATCH_CHARS);
    const detail = kept.length
      ? `Restored ${restored.length} files reverted by discard; kept ${kept.length} changed files.`
      : `Restored ${restored.length} files reverted by discard.`;
    return Object.freeze({
      status: kept.length ? "discarded" : "direct", files: journal.changes(), ...(patch ? { patch } : {}), ...(truncated ? { patchTruncated: true } : {}),
      detail, ...(kept.length ? { conflicts: Object.freeze(kept) } : {}),
    });
  }

  private async rebase(child: Child, workspace: SubagentWorkspace): Promise<SubagentRun> {
    assertRebasable(workspace, child.run.integration);
    this.assertCapacity(1);
    child.integrating = true;
    this.live.add(child);
    let conflicts: readonly string[];
    try {
      const rebased = await this.serialize(() => this.workspaces.rebase(workspace));
      conflicts = rebased.conflicts;
      child.run = this.snapshot({ ...child.run, workspace: rebased.workspace, updatedAt: Date.now() });
      this.changed(child, true);
    } finally {
      child.integrating = false;
      this.live.delete(child);
    }
    return this.restart(child.run.id, { prompt: rebaseFollowup(conflicts) }, { attempt: child.run.attempt });
  }

  private async resolveWorkspace(workspace: SubagentWorkspace, run: SubagentRun, action: "apply" | "discard", markers: boolean): Promise<SubagentIntegration> {
    if (action === "apply") return this.integrateCheckout(run, workspace, { force: true, markers, pending: run.integration?.strays });
    await this.workspaces.remove(workspace);
    const discarded: SubagentIntegration = Object.freeze({ status: "discarded", files: discardedFiles(run.integration) });
    await this.syncCheckoutPatch(run, workspace, discarded);
    return discarded;
  }

  private settle(child: Child, controller: AbortController, outcome?: string | SubagentPause, error?: unknown, integration?: SubagentIntegration): void {
    inFlight.delete(controller);
    if (child.controller !== controller) return;
    this.live.delete(child);
    child.controller = undefined;
    child.integrating = false;
    this.leases.release(child.run.id);
    if (this.children.get(child.run.id) !== child) return;
    this.settleLive(child);
    child.run = this.settledRunSnapshot(child, controller, outcome, error, integration);
    if (this.disposed) return;
    this.retainCheckpoint(child, error);
    this.persistSettlement(child);
    this.recordSettledOrchestration(child.run);
    if (this.store?.appendActivity) child.activity.push({ sequence: (child.run.events.at(-1)?.sequence ?? 0) + 1, kind: "notice", timestamp: Date.now(), text: settlementNotice(child.run) });
    this.finishSettledResult(child);
    if (child.compactionRequested && !child.controller) this.compactIdle(child);
    this.settleClaims(child);
    this.drainPendingInboxes();
  }

  private finishSettledResult(child: Child): void {
    const key = `${child.run.id}:${child.run.attempt}`;
    const linted = this.applyReporterLint(child);
    if (linted === "bounce") return;
    if (linted === "pass") {
      child.run = this.snapshot({ ...child.run, reviewState: "accepted", resultAcknowledged: true });
      this.settledAttempts.set(key, child.run);
      this.results.delete(key);
      this.publish(child, attemptSettled(child.run));
      this.checkWaiters();
      this.changed(child, true);
      this.deliverInbox(child);
      return;
    }
    this.settledAttempts.set(key, this.snapshot(child.run));
    if (!settledPauseRequest(child.run)) {
      this.results.set(key, this.snapshot(child.run));
      if (child.run.role) this.syncReviewEntry(child.run, "queued");
    }
    this.publish(child, attemptSettled(child.run));
    this.checkWaiters();
    this.changed(child, true);
    this.deliverInbox(child);
  }


  private computeReporterLint(run: SubagentRun): ReturnType<typeof lintReporterSubmission> | undefined {
    const state = this.ownedState(this.orchestrationStoreFor(run.targetDir!));
    if (!state) return undefined;
    return lintReporterSubmission({
      targetDir: run.targetDir!, report: run.report!, parentFindingIds: run.parentFindingIds ?? [],
      lintRetries: run.lintRetries ?? 0, state,
    });
  }

  private handleReporterLintOutcome(child: Child, outcome: ReturnType<typeof lintReporterSubmission> | undefined): "pass" | "bounce" | "escalate" | "skipped" {
    if (!outcome || outcome.status === "skipped") return "skipped";
    if (outcome.status === "pass") {
      this.markReportAccepted(child.run, outcome.submissionDir);
      return "pass";
    }
    if (outcome.status === "bounce") return this.bounceReporter(child, outcome.message ?? "SubmissionLinter failed. Fix the objective defects and resubmit.");
    this.postToMain(child, outcome.message ?? "SubmissionLinter failed after one retry.");
    return "escalate";
  }

  private applyReporterLint(child: Child): "pass" | "bounce" | "escalate" | "skipped" {
    const run = child.run;
    if (run.role !== "hacker_reporter" || !run.targetDir || !run.report) return "skipped";
    if (run.status !== "completed" && run.status !== "partial") return "skipped";
    try {
      return this.handleReporterLintOutcome(child, this.computeReporterLint(run));
    } catch {
      return "skipped";
    }
  }

  private bounceReporter(child: Child, message: string): "bounce" | "escalate" {
    const run = child.run;
    if (!this.enabled) {
      this.postToMain(child, message);
      return "escalate";
    }
    child.run = this.snapshot({ ...child.run, lintRetries: (run.lintRetries ?? 0) + 1, reviewState: "followup_sent", resultAcknowledged: true });
    this.settledAttempts.set(`${run.id}:${run.attempt}`, child.run);
    try {
      this.send(run.id, { text: message });
      return "bounce";
    } catch {
      this.postToMain(child, message);
      return "escalate";
    }
  }

  private markReportAccepted(run: SubagentRun, submissionDir: string | undefined): void {
    if (!run.targetDir) return;
    const store = this.orchestrationStoreFor(run.targetDir);
    const state = this.ownedState(store);
    if (!state) return;
    const parentIds = run.parentFindingIds ?? [];
    const findings = state.findings.map((finding) => {
      return matchesFindingId(finding.id, parentIds)
        ? { ...finding, reportEvidenceVersion: finding.evidenceVersion, ...(submissionDir ? { submissionDir } : {}), reportPath: submissionDir ? `${submissionDir}/report.md` : finding.reportPath }
        : finding;
    });
    const key = `${run.id}:${run.attempt}`;
    const reviewQueue = state.reviewQueue.map((entry) => entry.key === key ? { ...entry, state: "accepted" as const, resolvedAt: Date.now() } : entry);
    const activeReviewKey = state.activeReviewKey === key ? undefined : state.activeReviewKey;
    store.saveState({ ...state, findings, reviewQueue, activeReviewKey, updatedAt: Date.now() });
    this.findingSnapshot = undefined;
    store.appendEvent({ kind: "report_lint_pass", childId: run.id, attempt: run.attempt });
  }

  async wait(id: string, timeoutMs?: number, signal?: AbortSignal): Promise<SubagentRun> {
    return (await this.waitFor([id], timeoutMs, signal))!;
  }

  async waitAny(ids?: readonly string[], timeoutMs?: number, signal?: AbortSignal): Promise<SubagentRun | undefined> {
    this.assertWait(timeoutMs, signal);
    if (ids) return this.waitFor(ids, timeoutMs, signal);
    const targets = [...this.live].filter(child => child.controller).map(child => child.run.id);
    const waitingForCapacity = this.enabled && targets.length > 0;
    for (const run of this.results.values()) {
      if (run.queuedAt === undefined || !waitingForCapacity) return run;
      targets.push(run.id);
    }
    return this.waitFor(targets, timeoutMs, signal);
  }

  private assertWait(timeoutMs?: number, signal?: AbortSignal): void {
    if (this.disposed) throw new Error("Subagent manager is disposed");
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647)) throw new Error("Wait timeout must be an integer between 0 and 2147483647 milliseconds");
    signal?.throwIfAborted();
  }

  private async waitFor(ids: readonly string[], timeoutMs?: number, signal?: AbortSignal): Promise<SubagentRun | undefined> {
    this.assertWait(timeoutMs, signal);
    const lookup = (): SubagentRun[] => ids.flatMap((id) => this.get(id) ?? []);
    const available = (runs: SubagentRun[]) => readySubagentRun(runs, this.enabled);
    const runs = lookup();
    if (runs.length !== ids.length) throw new Error("Unknown child ID in this session");
    const ready = available(runs);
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
        else resolve(available(current) ?? current.find(isLiveSubagentRun) ?? current[0]);
      };
      const abort = (): void => { cleanup(); reject(signal?.reason ?? new DOMException("Aborted", "AbortError")); };
      const waiter: Waiter = { reject: fail, check: () => {
        const current = lookup();
        if (current.length !== ids.length || available(current)) finish();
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

  private updateGeneration(child: Child, event: AgentEvent): void {
    if (event.type === "turn-start" || event.type === "model-submitted" || event.type === "turn-error" || event.type === "turn-aborted") {
      if (child.generation) {
        child.generation = undefined;
        this.notify();
      }
      return;
    }
    if (child.routeChange || (event.type !== "generation-progress" && event.type !== "generation-completed")) return;
    const metrics = event.type === "generation-completed" && event.progress !== undefined ? event.progress : event.metrics;
    if (!metrics || generationTokensPerSecond(metrics) === undefined) return;
    child.generation = Object.freeze({ ...metrics });
    this.notify();
  }

  private publish(child: Child, event: AgentEvent): void {
    this.updateGeneration(child, event);
    if (event.type === "compaction-completed" && event.afterTokens !== undefined) {
      const { summary, beforeTokens, afterTokens } = event;
      const compaction = { attempt: child.run.attempt, summary, beforeTokens, afterTokens, duringTurn: true as const };
      child.run = this.snapshot({ ...child.run, compaction });
      this.changed(child, true);
    }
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
    if (!isLiveSubagentRun(child.run)) {
      const key = `${child.run.id}:${child.run.attempt}`;
      const current = this.snapshot(child.run);
      if (this.settledAttempts.has(key)) this.settledAttempts.set(key, current);
      if (this.results.has(key)) this.results.set(key, current);
    }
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
      else void claimRegistry.release(this.claimId(child.run.id));
      this.persistCheckpoint(child);
      this.settleLive(child);
      if (child.persistenceTimer || child.activity.length) this.flush(child);
    }
    this.leases.clear();
    this.elsewhere.dispose();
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
      if (!child.controller) void claimRegistry.release(this.claimId(child.run.id));
      child.checkpoint = undefined;
      clearTimeout(child.persistenceTimer);
    }
    this.children.clear();
    this.findingSnapshot = undefined;
    this.cacheObservations.length = 0;
    this.live.clear();
    this.idleCheckpoints.clear();
    this.results.clear();
    this.settledAttempts.clear();
    this.leases.clear();
    this.stores.clear();
    this.checkWaiters();
    this.store?.remove(this.parentSessionId);
    this.notify(true);
  }
}

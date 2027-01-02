import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { escapeSubagentActivityText, formatSubagentActivityHeader } from "../agent/subagents/activity-framing.js";
import { isSubagentContextLimit } from "../agent/subagents/context-limit.js";
import { needsSubagentAttention } from "../agent/subagents/attention.js";
import { excerpt, TOOL_ACTIVITY_CHARS, TOOL_ACTIVITY_LIMIT } from "../agent/subagents/diagnostics.js";
import { deliveryEvidence } from "../agent/subagents/handoff.js";
import { SUBAGENT_CALL_LIMITS, validWorkerRuntime } from "../agent/subagents/types.js";
import { HACKER_CALL_LIMITS } from "../agent/subagents/hacker-types.js";
import { sanitizeHackerFields, validHackerFields } from "../agent/subagents/hacker-assignment.js";
import type { SubagentPause, SubagentEvent, SubagentFileChange, SubagentIntegration, SubagentMessage, SubagentRun, SubagentStore, SubagentWorkspace } from "../agent/subagents/types.js";
import { redactSecrets } from "../llm/provider.js";
import { sanitizeDisplayText } from "../ui-core/rendering/sanitize-display.js";
import { getHistoryDir } from "./paths.js";
import { sanitizeThinking } from "./session-model.js";

export const SUBAGENT_LIMITS = Object.freeze({ records: 24, events: 96, chars: 128_000, report: 4 * 1024 * 1024, title: 120, prompt: 12_000, context: 24_000, messages: 32 });
const MAX_ARCHIVED_ATTEMPTS = SUBAGENT_LIMITS.records * 2;
const MAX_FILE_BYTES = 6 * (2 * SUBAGENT_LIMITS.report + SUBAGENT_LIMITS.chars) + 65_536;
const FILE_NAME = /^[a-f0-9]{64}\.json$/;
const ATTEMPT_FILE_NAME = /^attempt-[a-f0-9]{64}\.json$/;
const hash = (value: string): string => createHash("sha256").update(value).digest("hex");

export function sanitizeSubagentText(value: string): string {
  return redactSecrets(sanitizeDisplayText(value))
    .replace(/\b(?:wk-|ws-)[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g, "[redacted]")
    .replace(/\bAKIA[A-Z0-9]{16}\b/g, "[redacted]")
    .replace(/(\b(?:bearer|authorization["']?\s*[:=]\s*["']?basic)\s+)[^\s,;"'}]+/gi, "$1[redacted]")
    .replace(/(\b(?:password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret)["']?\s*[=:]\s*)(?!\[redacted\])(?:"[^"\n]*(?:"|$)|'[^'\n]*(?:'|$)|[^\s,;]+)/gi, "$1[redacted]")
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, "[redacted private key]");
}

export function isValidSubagentParentId(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.length > 256) return false;
  // Generated session IDs can contain sk- across the timestamp/entropy boundary.
  return /^(?:sess-)?[a-z0-9]{8,11}-[a-z0-9]{0,6}$/.test(value) || sanitizeSubagentText(value) === value;
}

const INTEGRATION_STATUSES = ["applied", "held", "conflict", "discarded", "none", "direct", "failed"];
const MAX_INTEGRATION_FILES = 512;
const MAX_PATCH_CHARS = 16_000;
const MAX_SHARED_FILES = 8;
const MAX_RUN_CLAIMS = 512;
const pathText = (value: unknown): value is string => typeof value === "string" && !!value.trim() && value.length <= 4096 && !value.includes("\0");
const pathList = (value: unknown, maximum: number): value is readonly string[] => Array.isArray(value) && value.length <= maximum && value.every(pathText);

function validWorkspace(value: unknown): value is SubagentWorkspace {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const workspace = value as SubagentWorkspace;
  return (workspace.isolation === "worktree" || workspace.isolation === "shared")
    && pathText(workspace.source) && pathText(workspace.checkout) && pathText(workspace.cwd)
    && (workspace.base === undefined || (typeof workspace.base === "string" && /^[0-9a-f]{40,64}$/.test(workspace.base)))
    && (workspace.linked === undefined || pathList(workspace.linked, 256));
}

const FILE_CHANGE_KINDS = ["added", "modified", "deleted"];
const optionalCount = (value: unknown): boolean => value === undefined || Number.isSafeInteger(value);
const optionalPaths = (value: unknown): boolean => value === undefined || pathList(value, MAX_INTEGRATION_FILES);
const optionalRawPaths = (value: unknown): boolean => value === undefined || (Array.isArray(value) && value.every(pathText));
const optionalText = (value: unknown, maximum: number): boolean => value === undefined || (typeof value === "string" && value.length <= maximum);
const optionalFlag = (value: unknown): boolean => value === undefined || typeof value === "boolean";

function validFileChange(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const file = value as SubagentFileChange;
  return pathText(file.path) && FILE_CHANGE_KINDS.includes(file.change) && optionalCount(file.additions) && optionalCount(file.deletions);
}

const validFiles = (value: unknown): boolean => Array.isArray(value) && value.length <= MAX_INTEGRATION_FILES && value.every(validFileChange);

function validIntegration(value: unknown): value is SubagentIntegration {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const integration = value as SubagentIntegration;
  return INTEGRATION_STATUSES.includes(integration.status) && validFiles(integration.files)
    && [integration.conflicts, integration.markers].every(optionalPaths) && optionalRawPaths(integration.strays)
    && optionalText(integration.patch, MAX_PATCH_CHARS) && optionalFlag(integration.patchTruncated) && optionalText(integration.detail, 4096);
}

function sanitizeWorkspace(workspace: SubagentWorkspace | undefined): SubagentWorkspace | undefined {
  if (!workspace || !validWorkspace(workspace)) return undefined;
  return Object.freeze({
    isolation: workspace.isolation, source: workspace.source, checkout: workspace.checkout, cwd: workspace.cwd,
    ...(workspace.base ? { base: workspace.base } : {}),
    ...(workspace.linked ? { linked: Object.freeze([...workspace.linked]) } : {}),
  });
}

function sanitizeIntegration(integration: SubagentIntegration | undefined): SubagentIntegration | undefined {
  if (!integration) return undefined;
  const files = integration.files.slice(0, MAX_INTEGRATION_FILES).map((file) => Object.freeze({
    path: sanitizeDisplayText(file.path).slice(0, 4096), change: file.change,
    ...(file.additions !== undefined ? { additions: file.additions } : {}),
    ...(file.deletions !== undefined ? { deletions: file.deletions } : {}),
  }));
  const list = (value: readonly string[] | undefined) => value === undefined ? undefined : Object.freeze(value.slice(0, MAX_INTEGRATION_FILES).map((path) => sanitizeDisplayText(path).slice(0, 4096)));
  const patch = integration.patch === undefined ? undefined : sanitizeSubagentText(integration.patch).slice(0, MAX_PATCH_CHARS);
  return Object.freeze({
    status: integration.status, files: Object.freeze(files),
    ...(integration.conflicts ? { conflicts: list(integration.conflicts) } : {}),
    ...(integration.markers ? { markers: list(integration.markers) } : {}),
    ...(integration.strays ? { strays: Object.freeze([...integration.strays]) } : {}),
    ...(patch ? { patch } : {}),
    ...(integration.patchTruncated ? { patchTruncated: true } : {}),
    ...(integration.detail ? { detail: sanitizeSubagentText(integration.detail).slice(0, 4096) } : {}),
  });
}

function cleanReport(report?: string): string | undefined {
  if (report === undefined) return undefined;
  const clean = sanitizeSubagentText(report);
  if (Buffer.byteLength(clean) > SUBAGENT_LIMITS.report) throw new Error("Subagent report exceeds the storage safety limit");
  return clean;
}

function cleanSummary(run: SubagentRun, report?: string): SubagentRun["lastKnownSummary"] {
  const summary = run.lastKnownSummary;
  if (summary) {
    const text = report !== undefined && summary.report === run.report ? report : cleanReport(summary.report)!;
    return Object.freeze({ attempt: summary.attempt, status: summary.status, report: text });
  }
  if (report && (run.status === "completed" || run.status === "partial")) return Object.freeze({ attempt: run.attempt, status: run.status, report });
  return undefined;
}

function cleanOptional(text: string | undefined, maximum: number): string | undefined {
  return text === undefined ? undefined : sanitizeSubagentText(text).slice(0, maximum);
}

function cleanToolActivity(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return Object.freeze(value.slice(-TOOL_ACTIVITY_LIMIT).filter((text): text is string => typeof text === "string")
    .map((text) => excerpt(sanitizeSubagentText(text), TOOL_ACTIVITY_CHARS)));
}

function cleanDelivery(run: SubagentRun) {
  const report = cleanReport(run.report);
  const lastKnownSummary = cleanSummary(run, report);
  const { pause, deliveredReportChars } = run;
  const available = deliveryEvidence({ pause, report, lastKnownSummary })?.length ?? 0;
  return { report, lastKnownSummary, resultAcknowledged: run.resultAcknowledged,
    deliveredReportChars: deliveredReportChars === undefined ? undefined : Math.min(deliveredReportChars, available),
    ...(pause ? { pause: Object.freeze({ status: pause.status, reason: pause.reason, elapsedMs: pause.elapsedMs, toolCalls: pause.toolCalls,
      recentCalls: Object.freeze(pause.recentCalls.slice(-2).map(call => sanitizeSubagentText(call).slice(0, 160))) }) } : {}) };
}

const sanitized = new WeakSet<SubagentRun>();

function cleanMessages(messages: readonly SubagentMessage[]): readonly SubagentMessage[] {
  return Object.freeze(messages.map(({ id, from, text, context, priority, timestamp }) => Object.freeze({
    id, from, timestamp,
    text: sanitizeSubagentText(text).slice(0, SUBAGENT_LIMITS.prompt),
    ...(context ? { context: sanitizeSubagentText(context).slice(0, SUBAGENT_LIMITS.context) } : {}),
    ...(priority ? { priority } : {}),
  })));
}

function cleanChoices({ chosenRoute, chosenThinking }: SubagentRun): Pick<SubagentRun, "chosenRoute" | "chosenThinking"> {
  const thinking = sanitizeThinking(chosenThinking);
  return {
    ...(chosenRoute && nonblank(chosenRoute.provider, 128) && nonblank(chosenRoute.model, 256) ? { chosenRoute: Object.freeze({
      provider: sanitizeSubagentText(chosenRoute.provider) as SubagentRun["provider"], model: sanitizeSubagentText(chosenRoute.model),
    }) } : {}),
    ...(thinking ? { chosenThinking: Object.freeze(thinking) } : {}),
  };
}

type TextCleaner = (value: string, maximum: number) => string;

function cleanBudget({ maxToolCalls, maxRuntimeMs }: SubagentRun): Pick<SubagentRun, "maxToolCalls" | "maxRuntimeMs"> {
  return {
    ...(maxToolCalls !== undefined ? { maxToolCalls } : {}),
    ...(maxRuntimeMs !== undefined ? { maxRuntimeMs } : {}),
  };
}

function cleanMailbox({ inbox, outbox, queuedAt }: SubagentRun): Pick<SubagentRun, "inbox" | "outbox" | "queuedAt"> {
  return {
    ...(inbox?.length ? { inbox: cleanMessages(inbox) } : {}),
    ...(inbox?.length && Number.isSafeInteger(queuedAt) ? { queuedAt } : {}),
    ...(outbox?.length ? { outbox: cleanMessages(outbox) } : {}),
  };
}

function cleanFollowup(followup: SubagentRun["followup"]): SubagentRun["followup"] {
  return followup && Object.freeze({
    prompt: cleanOptional(followup.prompt, SUBAGENT_LIMITS.prompt), context: cleanOptional(followup.context, SUBAGENT_LIMITS.context),
    ...(followup.from ? { from: followup.from } : {}),
  });
}

function cleanContextUsage({ contextLimitTokens, contextTokens, compaction }: SubagentRun, clean: TextCleaner): Pick<SubagentRun, "contextLimitTokens" | "contextTokens" | "compaction"> {
  const validCompaction = compaction && validTokenCount(compaction.beforeTokens) && validTokenCount(compaction.afterTokens)
    && validTokenCount(compaction.attempt) && typeof compaction.summary === "string";
  return {
    ...(isSubagentContextLimit(contextLimitTokens) ? { contextLimitTokens } : {}),
    ...(validTokenCount(contextTokens) ? { contextTokens } : {}),
    ...(validCompaction ? { compaction: Object.freeze({
      attempt: compaction.attempt, beforeTokens: compaction.beforeTokens,
      afterTokens: compaction.afterTokens, summary: clean(compaction.summary, 16_000),
      ...(compaction.duringTurn === true ? { duringTurn: true as const } : {}),
    }) } : {}),
  };
}

function cleanImplementFields(run: SubagentRun): Pick<SubagentRun, "mode" | "scope" | "isolation" | "fixedScope" | "sharedFiles" | "claims"> {
  if (run.mode !== "implement") return {};
  return {
    mode: "implement", scope: Object.freeze([...(run.scope ?? [])]),
    ...(run.isolation === "worktree" || run.workspace?.isolation === "worktree" ? { isolation: "worktree" } : {}),
    ...(run.fixedScope === true ? { fixedScope: true } : {}),
    ...(run.sharedFiles?.length ? { sharedFiles: Object.freeze(run.sharedFiles.slice(0, MAX_SHARED_FILES)) } : {}),
    ...(run.claims?.length ? { claims: Object.freeze(run.claims.slice(0, MAX_RUN_CLAIMS)) } : {}),
  };
}

export function sanitizeSubagentRun(run: SubagentRun): SubagentRun {
  if (sanitized.has(run)) return run;
  const clean: TextCleaner = (value, maximum) => sanitizeSubagentText(value).slice(0, maximum);
  const toolActivity = cleanToolActivity(run.toolActivity);
  const base = {
    id: run.id, parentSessionId: run.parentSessionId, attempt: run.attempt,
    status: run.status, createdAt: run.createdAt, startedAt: run.startedAt, updatedAt: run.updatedAt,
    recovery: run.recovery,
    ...cleanBudget(run),
    ...cleanDelivery(run),
    title: clean(run.title, SUBAGENT_LIMITS.title),
    prompt: clean(run.prompt, SUBAGENT_LIMITS.prompt),
    context: cleanOptional(run.context, SUBAGENT_LIMITS.context),
    ...cleanMailbox(run),
    followup: cleanFollowup(run.followup),
    cwd: clean(run.cwd, 4096),
    provider: clean(run.provider, 128) as SubagentRun["provider"],
    model: clean(run.model, 256),
    activeProvider: cleanOptional(run.activeProvider, 128) as SubagentRun["activeProvider"],
    activeModel: cleanOptional(run.activeModel, 256),
    ...cleanChoices(run),
    ...cleanContextUsage(run, clean),
    error: cleanOptional(run.error, 4096),
    ...cleanImplementFields(run),
    ...sanitizeHackerFields(run, clean),
    ...(run.workspace ? { workspace: sanitizeWorkspace(run.workspace) } : {}),
    ...(run.integration ? { integration: sanitizeIntegration(run.integration) } : {}),
  };
  const metadata = [base.title, base.prompt, base.context, base.followup?.prompt, base.followup?.context, base.cwd, base.provider, base.model, base.error, base.id, base.parentSessionId];
  const budget = SUBAGENT_LIMITS.chars - metadata.reduce((sum, value) => sum + (value?.length ?? 0), 0);
  const snapshot = Object.freeze({ ...base, events: cleanEvents(run.events, budget), ...(toolActivity ? { toolActivity } : {}) });
  sanitized.add(snapshot);
  return snapshot;
}

function serializeRun(run: SubagentRun): string {
  const clean = sanitizeSubagentRun(run);
  const summary = clean.lastKnownSummary;
  const redundant = summary && summary.attempt === clean.attempt && summary.status === clean.status && summary.report === clean.report;
  return JSON.stringify(redundant ? { ...clean, lastKnownSummary: undefined } : clean);
}

function cleanEvents(events: readonly SubagentEvent[], remaining: number): readonly SubagentEvent[] {
  const retained: SubagentEvent[] = [];
  for (const { sequence, kind, timestamp, text } of events.slice(-SUBAGENT_LIMITS.events).reverse()) {
    if (remaining <= 0) break;
    const clean = sanitizeSubagentText(text).slice(0, remaining);
    remaining -= clean.length;
    retained.push(Object.freeze({ sequence, kind, timestamp, text: clean }));
  }
  return Object.freeze(retained.reverse());
}

function validTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validPause(pause: SubagentPause): boolean {
  return pause?.status === "paused" && ["requested", "time", "idle", "tool_calls", "duplicate_reads", "invalid_replies"].includes(pause.reason)
    && validTokenCount(pause.elapsedMs) && validTokenCount(pause.toolCalls) && Array.isArray(pause.recentCalls)
    && pause.recentCalls.length <= 2 && pause.recentCalls.every((text) => typeof text === "string" && text.length <= 160);
}

function validRunStatus(run: SubagentRun): boolean {
  if (run.pause !== undefined) return ["paused", "stopped"].includes(run.status) && validPause(run.pause);
  return ["running", "stopping", "completed", "partial", "stopped", "error"].includes(run.status);
}

function needsRetention(run: SubagentRun): boolean {
  return needsSubagentAttention(run);
}

const bounded = (value: unknown, maximum: number): value is string => typeof value === "string" && value.length <= maximum;
const nonblank = (value: unknown, maximum: number): boolean => bounded(value, maximum) && !!value.trim();
const validReport = (value: unknown): value is string => bounded(value, SUBAGENT_LIMITS.report) && Buffer.byteLength(value) <= SUBAGENT_LIMITS.report;
const optional = <T>(value: T | undefined, valid: (value: T) => boolean): boolean => value === undefined || valid(value);

function validSummary(summary: SubagentRun["lastKnownSummary"], attempt: number): boolean {
  if (summary === undefined) return true;
  return !!summary && validTokenCount(summary.attempt) && summary.attempt >= 1 && summary.attempt <= attempt
    && ["completed", "partial"].includes(summary.status) && validReport(summary.report) && !!summary.report.trim();
}

function validFollowup(followup: NonNullable<SubagentRun["followup"]>): boolean {
  if (!followup || typeof followup !== "object" || Array.isArray(followup)) return false;
  if (followup.prompt === undefined && followup.context === undefined) return false;
  if (followup.from !== undefined && followup.from !== "user") return false;
  return (["prompt", "context"] as const).every((name) => optional(followup[name], (value) => bounded(value, SUBAGENT_LIMITS[name]) && !!sanitizeSubagentText(value).trim()));
}

function validMessages(messages: readonly SubagentMessage[]): boolean {
  return Array.isArray(messages) && messages.length <= SUBAGENT_LIMITS.messages && messages.every((message: SubagentMessage) => message
    && nonblank(message.id, 128) && ["main", "user", "subagent"].includes(message.from) && Number.isFinite(message.timestamp)
    && nonblank(message.text, SUBAGENT_LIMITS.prompt) && optional(message.context, (text) => bounded(text, SUBAGENT_LIMITS.context))
    && optional(message.priority, (value) => value === "urgent" || value === "normal"));
}

function callLimit(run: SubagentRun): number {
  return run.role ? HACKER_CALL_LIMITS[run.role] : SUBAGENT_CALL_LIMITS[run.mode ?? "research"];
}

function validAssignment(run: SubagentRun): boolean {
  return nonblank(run.title, SUBAGENT_LIMITS.title) && nonblank(run.prompt, SUBAGENT_LIMITS.prompt) && nonblank(run.cwd, 4096)
    && optional(run.maxToolCalls, calls => Number.isSafeInteger(calls) && calls > 0 && calls <= callLimit(run))
    && optional(run.maxRuntimeMs, validWorkerRuntime) && optional(run.inbox, validMessages) && optional(run.outbox, validMessages)
    && optional(run.context, (text) => bounded(text, SUBAGENT_LIMITS.context)) && optional(run.followup, validFollowup)
    && validHackerFields(run);
}

function validRoute(run: SubagentRun): boolean {
  return nonblank(run.provider, 128) && nonblank(run.model, 256)
    && optional(run.activeProvider, (value) => nonblank(value, 128)) && optional(run.activeModel, (value) => nonblank(value, 256))
    && optional(run.contextLimitTokens, isSubagentContextLimit) && optional(run.contextTokens, validTokenCount);
}

function validImplementFields(run: SubagentRun): boolean {
  return pathList(run.scope, 32) && run.scope.length > 0 && optionalFlag(run.fixedScope)
    && optional(run.isolation, (isolation) => isolation === "shared" || isolation === "worktree")
    && optional(run.sharedFiles, (files) => pathList(files, MAX_SHARED_FILES)) && optional(run.claims, (claims) => pathList(claims, MAX_RUN_CLAIMS));
}

function validRunScope(run: SubagentRun): boolean {
  if (!optional(run.workspace, validWorkspace) || !optional(run.integration, validIntegration)) return false;
  if (run.mode === "implement") return validImplementFields(run);
  const implementOnly = [run.scope, run.isolation, run.fixedScope, run.sharedFiles, run.claims].every((value) => value === undefined);
  return (run.mode === undefined || run.mode === "research") && implementOnly;
}

function validRunOwner(run: SubagentRun, parentSessionId: string): boolean {
  return isValidSubagentParentId(parentSessionId) && run.parentSessionId === parentSessionId
    && typeof run.id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(run.id) && sanitizeSubagentText(run.id) === run.id;
}

function validAttempt(run: SubagentRun): boolean {
  return validTokenCount(run.attempt) && run.attempt >= 1 && validRunStatus(run)
    && Number.isFinite(run.createdAt) && Number.isFinite(run.updatedAt) && optional(run.startedAt, Number.isFinite)
    && optional(run.recovery, (mode) => ["exact", "history", "fresh"].includes(mode));
}

function validDelivery(run: SubagentRun): boolean {
  if (!validSummary(run.lastKnownSummary, run.attempt) || !optional(run.report, validReport)) return false;
  const available = deliveryEvidence(run)?.length ?? 0;
  return optional(run.error, (text) => bounded(text, 4096)) && optional(run.resultAcknowledged, (value) => typeof value === "boolean")
    && optional(run.deliveredReportChars, (chars) => validTokenCount(chars) && chars <= available);
}

function validEvents(events: readonly SubagentEvent[]): boolean {
  if (!Array.isArray(events) || events.length > SUBAGENT_LIMITS.events) return false;
  return events.every((event: SubagentEvent) => event && ["assistant", "tool", "notice"].includes(event.kind)
    && validTokenCount(event.sequence) && Number.isFinite(event.timestamp) && bounded(event.text, SUBAGENT_LIMITS.chars));
}

function validRun(value: unknown, parentSessionId: string): value is SubagentRun {
  if (!value || typeof value !== "object") return false;
  const run = value as SubagentRun;
  return validRunOwner(run, parentSessionId) && validAttempt(run) && validAssignment(run) && validRoute(run)
    && validRunScope(run) && validDelivery(run) && validEvents(run.events);
}

const LEGACY_DIRECTION_CHARS = 2_000;

function restoredInbox(run: SubagentRun): Pick<SubagentRun, "inbox"> {
  const direction: unknown = Reflect.get(run, "queuedDirection");
  if (run.inbox?.length || typeof direction !== "string" || !nonblank(direction, LEGACY_DIRECTION_CHARS)) return {};
  return { inbox: [{ id: `direction-${run.attempt}`, from: "main", text: direction, timestamp: run.updatedAt }] };
}

export function restoreSubagentRun(value: unknown, parentSessionId: string): SubagentRun | undefined {
  if (!validRun(value, parentSessionId)) return undefined;
  const run: SubagentRun = { ...value, ...restoredInbox(value), recovery: value.events.length || value.report || value.lastKnownSummary || value.compaction ? "history" : "fresh" };
  if (run.status !== "running" && run.status !== "stopping") return sanitizeSubagentRun(run);
  return sanitizeSubagentRun({
    ...run, status: "stopped", resultAcknowledged: false, deliveredReportChars: 0, error: "Interrupted before completion; restart explicitly.",
    events: [...run.events, { sequence: Math.max(0, ...run.events.map((event) => event.sequence)) + 1, kind: "notice", text: "Interrupted before completion; restart explicitly.", timestamp: Date.now() }],
  });
}

export class FileSubagentStore implements SubagentStore {
  private readonly root: string;

  constructor(historyDir = getHistoryDir()) {
    this.root = join(historyDir, "subagents");
  }

  private directory(parentSessionId: string, create = false): string | undefined {
    if (!parentSessionId || parentSessionId.length > 256) throw new Error("Invalid parent session ID");
    const directory = join(this.root, hash(parentSessionId));
    for (const path of [this.root, directory]) {
      if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
      try {
        const stat = lstatSync(path);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe subagent history directory");
        if (create) chmodSync(path, 0o700);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    }
    return directory;
  }

  private files(directory: string, attempts = false): string[] {
    const result: string[] = [];
    const handle = opendirSync(directory);
    try {
      while (true) {
        const entry = handle.readSync();
        if (!entry) break;
        if (entry.isFile() && (attempts ? ATTEMPT_FILE_NAME : FILE_NAME).test(entry.name)) result.push(entry.name);
      }
    } finally {
      handle.closeSync();
    }
    return result;
  }

  private read(directory: string, name: string, parentSessionId: string): SubagentRun | undefined {
    let fd: number | undefined;
    try {
      fd = openSync(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return undefined;
      const buffer = Buffer.alloc(stat.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const count = readSync(fd, buffer, length, buffer.length - length, null);
        if (!count) break;
        length += count;
      }
      if (length > stat.size) return undefined;
      const data: unknown = JSON.parse(buffer.subarray(0, length).toString("utf8"));
      if (validRun(data, parentSessionId) &&
          (name === `${hash(data.id)}.json` || name === `attempt-${hash(`${data.id}:${data.attempt}`)}.json`)) return data;
    } catch {
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    return undefined;
  }

  load(parentSessionId: string): readonly SubagentRun[] {
    const directory = this.directory(parentSessionId);
    if (!directory) return [];
    const runs: SubagentRun[] = [];
    for (const name of this.files(directory)) {
      const run = this.read(directory, name, parentSessionId);
      if (run) runs.push(run);
    }
    let settled = 0;
    return runs.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
      .filter((run) => needsRetention(run) || run.role !== undefined || settled++ < SUBAGENT_LIMITS.records)
      .flatMap((run) => restoreSubagentRun(run, parentSessionId) ?? []);
  }

  save(run: SubagentRun): void {
    if (!validRun(run, run.parentSessionId)) throw new Error("Invalid subagent record");
    const directory = this.directory(run.parentSessionId, true)!;
    const target = join(directory, `${hash(run.id)}.json`);
    const temporary = join(directory, `.${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, serializeRun(run), { encoding: "utf8", mode: 0o600, flag: "wx" });
      renameSync(temporary, target);
    } finally {
      rmSync(temporary, { force: true });
    }
    if (run.status === "running" || run.status === "stopping") return;
    const names = this.files(directory);
    if (names.length <= SUBAGENT_LIMITS.records) return;
    const files = names.map((name) => {
      const record = this.read(directory, name, run.parentSessionId);
      return { name, active: !!record && (needsRetention(record) || record.role !== undefined), updatedAt: record?.updatedAt ?? -Infinity, createdAt: record?.createdAt ?? -Infinity, id: record?.id ?? "" };
    });
    files.sort((a, b) => Number(b.active) - Number(a.active) || Number(b.name === `${hash(run.id)}.json`) - Number(a.name === `${hash(run.id)}.json`) || b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || b.id.localeCompare(a.id));
    for (const file of files.filter((file) => !file.active).slice(SUBAGENT_LIMITS.records)) {
      rmSync(join(directory, file.name), { force: true });
      rmSync(join(directory, file.name.replace(/\.json$/, ".activity.txt")), { force: true });
    }
  }

  loadAttempts(parentSessionId: string): readonly SubagentRun[] {
    const directory = this.directory(parentSessionId);
    if (!directory) return [];
    return this.files(directory, true).flatMap((name) => {
      const run = this.read(directory, name, parentSessionId);
      return run ? [run] : [];
    });
  }

  saveAttempt(run: SubagentRun): void {
    if (!validRun(run, run.parentSessionId)) throw new Error("Invalid subagent attempt");
    const directory = this.directory(run.parentSessionId, true)!;
    const savedName = `attempt-${hash(`${run.id}:${run.attempt}`)}.json`;
    const temporary = join(directory, `.${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, serializeRun(run), { encoding: "utf8", mode: 0o600, flag: "wx" });
      renameSync(temporary, join(directory, savedName));
    } finally {
      rmSync(temporary, { force: true });
    }
    if (!run.resultAcknowledged) return;
    const names = this.files(directory, true);
    if (names.length <= MAX_ARCHIVED_ATTEMPTS) return;
    const files = names.map((name) => {
      const record = this.read(directory, name, run.parentSessionId);
      return { name, retained: !!record && (!record.resultAcknowledged || record.role !== undefined), updatedAt: record?.updatedAt ?? -Infinity, attempt: record?.attempt ?? -Infinity, id: record?.id ?? "" };
    });
    files.sort((a, b) => Number(b.retained) - Number(a.retained) || Number(b.name === savedName) - Number(a.name === savedName) || b.updatedAt - a.updatedAt || b.attempt - a.attempt || b.id.localeCompare(a.id));
    for (const file of files.filter((file) => !file.retained).slice(MAX_ARCHIVED_ATTEMPTS)) rmSync(join(directory, file.name), { force: true });
  }

  activityPath(parentSessionId: string, id: string): string | undefined {
    const directory = this.directory(parentSessionId);
    if (!directory) return undefined;
    const path = join(directory, `${hash(id)}.activity.txt`);
    try {
      const info = lstatSync(path);
      return info.isFile() && !info.isSymbolicLink() ? path : undefined;
    } catch {
      return undefined;
    }
  }

  patchPath(parentSessionId: string, childId: string): string | undefined {
    const directory = this.directory(parentSessionId);
    return directory ? join(directory, "patches", `${hash(childId)}.patch`) : undefined;
  }

  journalDirectory(parentSessionId: string, childId: string): string | undefined {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(childId)) return undefined;
    const directory = this.directory(parentSessionId, true);
    return directory ? join(directory, "journal", childId) : undefined;
  }

  appendActivity(run: SubagentRun, events: readonly SubagentEvent[]): void {
    if (!validRun(run, run.parentSessionId)) throw new Error("Invalid subagent activity owner");
    const directory = this.directory(run.parentSessionId, true)!;
    const fd = openSync(join(directory, `${hash(run.id)}.activity.txt`), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const info = fstatSync(fd);
      if (!info.isFile()) throw new Error("Unsafe subagent activity file");
      const header = info.size === 0
        ? `# ${run.title}\nAgent: ${run.id}\nWorkspace: ${run.cwd}\n\n## Assignment\n${run.prompt}\n${run.context ? `\n## Context\n${run.context}\n` : ""}\n## Activity\n`
        : "";
      const body = events.map((event) => `\n${formatSubagentActivityHeader(run.attempt, event)}\n${escapeSubagentActivityText(sanitizeSubagentText(event.text))}\n`).join("");
      writeFileSync(fd, escapeSubagentActivityText(sanitizeSubagentText(header)) + body, "utf8");
    } finally {
      closeSync(fd);
    }
  }

  remove(parentSessionId: string): void {
    const directory = this.directory(parentSessionId);
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
}

export function createSubagentStore(historyDir?: string): SubagentStore {
  return new FileSubagentStore(historyDir);
}

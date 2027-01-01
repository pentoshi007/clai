import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import type { ChatMessage } from "../../types.js";
import { appendJsonlLine, ensurePrivateDir, readSafeJson, writeAtomicBytes, writeAtomicJson, writeAtomicText } from "./atomic-store.js";
import { validDebrief } from "./hacker-assignment.js";
import type { DebriefPayload, OrchestrationPhase, OrchestrationState, ReviewQueueEntry } from "./hacker-types.js";
import type { LeaseRecord } from "./hacker-leases.js";
import type { SubagentCheckpoint } from "./types.js";

const ORCHESTRATION_DIR = ".clai-orchestration";
const MAX_STATE_BYTES = 4 * 1024 * 1024;
const MAX_CHECKPOINT_BYTES = 16 * 1024 * 1024;
const MAX_DEBRIEF_BYTES = 1024 * 1024;
const MAX_META_BYTES = 256 * 1024;
const CHECKPOINT_MESSAGE_LIMIT = 4000;
const TRUNCATED_MARKER = "\n[truncated for checkpoint size]";
const CHILD_ID = /^[A-Za-z0-9_-]{1,128}$/;

const PHASES: readonly OrchestrationPhase[] = [
  "entry_router", "init", "recon", "recon_review", "plan_partitions", "testing",
  "global_review", "validation_gate", "reporting", "complete", "partial_blocked", "paused_by_user", "followup_qa",
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

function validStateCounts(value: Record<string, unknown>): boolean {
  return Number.isFinite(value.reconRevisions) && Number.isFinite(value.reviewerRounds)
    && Number.isFinite(value.coverageEpoch) && Number.isFinite(value.maxConcurrent) && Number.isFinite(value.updatedAt);
}

function validStateScalars(value: Record<string, unknown>): boolean {
  return value.schemaVersion === 1
    && typeof value.sessionId === "string"
    && typeof value.targetDir === "string"
    && typeof value.engagementType === "string"
    && typeof value.phase === "string" && (PHASES as readonly string[]).includes(value.phase)
    && validStateCounts(value);
}

function validOrchestrationState(value: unknown): value is OrchestrationState {
  if (!isRecord(value) || !validStateScalars(value)) return false;
  return Array.isArray(value.partitions) && Array.isArray(value.reviewQueue) && Array.isArray(value.findings)
    && Array.isArray(value.capabilities) && Array.isArray(value.deadEnds) && Array.isArray(value.frontier)
    && Array.isArray(value.reviewerHistory);
}

function validCheckpoint(value: unknown): value is SubagentCheckpoint {
  return isRecord(value) && Array.isArray(value.messages);
}

function shrinkMessages(messages: readonly ChatMessage[], maxChars: number, omitImages: boolean): ChatMessage[] {
  return messages.map((message, index) => {
    if (index < 2) return message;
    const truncate = message.content.length > maxChars;
    const content = truncate ? message.content.slice(0, maxChars) + TRUNCATED_MARKER : message.content;
    if (!omitImages || !message.images?.length) return truncate ? { ...message, content } : message;
    return { ...message, images: undefined, content: `${content}\n[Images omitted for checkpoint size]` };
  });
}

export function boundCheckpoint(checkpoint: SubagentCheckpoint, maxBytes = MAX_CHECKPOINT_BYTES): SubagentCheckpoint {
  if (Buffer.byteLength(JSON.stringify(checkpoint)) <= maxBytes) return checkpoint;
  const firstPass = { ...checkpoint, messages: shrinkMessages(checkpoint.messages, CHECKPOINT_MESSAGE_LIMIT, false) };
  if (Buffer.byteLength(JSON.stringify(firstPass)) <= maxBytes) return firstPass;
  let limit = CHECKPOINT_MESSAGE_LIMIT;
  for (;;) {
    const bounded = { ...checkpoint, messages: shrinkMessages(checkpoint.messages, limit, true) };
    const bytes = Buffer.byteLength(JSON.stringify(bounded));
    if (bytes <= maxBytes) return bounded;
    if (!(limit > 0)) throw new Error(`Checkpoint prefix and required metadata exceed ${maxBytes} bytes.`);
    limit = Math.floor(limit * Math.min(0.5, maxBytes / bytes));
  }
}

function childSegment(childId: string): string {
  if (!CHILD_ID.test(childId)) throw new Error("Invalid child ID for orchestration shard");
  return childId;
}

export class OrchestrationStore {
  constructor(readonly targetDir: string) {}

  get root(): string {
    return join(this.targetDir, ORCHESTRATION_DIR);
  }

  get statePath(): string {
    return join(this.root, "state.json");
  }

  get eventsPath(): string {
    return join(this.root, "events.jsonl");
  }

  get reviewQueuePath(): string {
    return join(this.root, "review-queue.jsonl");
  }

  get leasesPath(): string {
    return join(this.root, "leases.json");
  }

  get summaryPath(): string {
    return join(this.root, "summary.json");
  }

  sharedDir(): string {
    return join(this.targetDir, "shared");
  }

  runDir(childId: string): string {
    return join(this.root, "runs", childSegment(childId));
  }

  ensureRunDir(childId: string): string {
    const dir = this.runDir(childId);
    for (const segment of [this.root, join(this.root, "runs")]) {
      if (existsSync(segment) && lstatSync(segment).isSymbolicLink()) throw new Error(`Unsafe symlinked orchestration directory: ${segment}`);
    }
    ensurePrivateDir(dir);
    return dir;
  }

  loadState(): OrchestrationState | undefined {
    return readSafeJson(this.statePath, MAX_STATE_BYTES, validOrchestrationState);
  }

  saveState(state: OrchestrationState): void {
    writeAtomicJson(this.statePath, state);
  }

  appendEvent(event: Record<string, unknown>): void {
    appendJsonlLine(this.eventsPath, { ...event, at: Date.now() });
  }

  appendReviewQueue(entry: ReviewQueueEntry): void {
    appendJsonlLine(this.reviewQueuePath, entry);
  }

  saveLeases(leases: readonly LeaseRecord[]): void {
    writeAtomicJson(this.leasesPath, leases);
  }

  saveSummary(summary: unknown): void {
    writeAtomicJson(this.summaryPath, summary);
  }

  writeCheckpoint(childId: string, attempt: number, checkpoint: SubagentCheckpoint): void {
    writeAtomicJson(join(this.ensureRunDir(childId), `checkpoint-a${attempt}.json`), boundCheckpoint(checkpoint));
  }

  readCheckpoint(childId: string, attempt: number): SubagentCheckpoint | undefined {
    return readSafeJson(join(this.runDir(childId), `checkpoint-a${attempt}.json`), MAX_CHECKPOINT_BYTES, validCheckpoint);
  }

  writeReport(childId: string, attempt: number, report: string): void {
    writeAtomicText(join(this.ensureRunDir(childId), `report-a${attempt}.md`), report);
  }

  writeDebrief(childId: string, attempt: number, debrief: DebriefPayload): void {
    writeAtomicJson(join(this.ensureRunDir(childId), `debrief-a${attempt}.json`), debrief);
  }

  readDebrief(childId: string, attempt: number): DebriefPayload | undefined {
    return readSafeJson(join(this.runDir(childId), `debrief-a${attempt}.json`), MAX_DEBRIEF_BYTES, validDebrief);
  }

  writeMeta(childId: string, meta: Record<string, unknown>): void {
    writeAtomicJson(join(this.ensureRunDir(childId), "meta.json"), meta);
  }

  readMeta(childId: string): Record<string, unknown> | undefined {
    return readSafeJson(join(this.runDir(childId), "meta.json"), MAX_META_BYTES, isRecord);
  }

  appendRunEvent(childId: string, event: Record<string, unknown>): void {
    appendJsonlLine(join(this.ensureRunDir(childId), "events.jsonl"), { ...event, at: Date.now() });
  }

  writeEvidence(childId: string, name: string, data: string | Buffer): string {
    const safeName = name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128) || "capture";
    const path = join(this.ensureRunDir(childId), "evidence", safeName);
    writeAtomicBytes(path, data);
    return path;
  }
}

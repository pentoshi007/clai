import { existsSync, lstatSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ChatMessage } from "../../types.js";
import { getDataDir } from "../../store/paths.js";
import { appendJsonlLine, ensurePrivateDir, readSafeFile, readSafeJson, writeAtomicBytes, writeAtomicJson, writeAtomicText } from "./atomic-store.js";
import { validDebrief } from "./hacker-assignment.js";
import type { DebriefPayload, OrchestrationPhase, OrchestrationState, ReviewQueueEntry } from "./hacker-types.js";
import type { LeaseRecord } from "./hacker-leases.js";
import type { SubagentCheckpoint } from "./types.js";

const ORCHESTRATION_DIR = ".clai-orchestration";
export const SUBAGENT_INDEX_PREFIX = "SUBAGENT INDEX";
export const SUBAGENT_INDEX_FILE = "agents.jsonl";
const MAX_STATE_BYTES = 4 * 1024 * 1024;
const MAX_CHECKPOINT_BYTES = 16 * 1024 * 1024;
const MAX_DEBRIEF_BYTES = 1024 * 1024;
const MAX_META_BYTES = 256 * 1024;
const MAX_AGENTS_BYTES = 1024 * 1024;
const MAX_INDEX_ENTRIES = 200;
const MAX_INDEX_BLOCK_CHARS = 6_000;
const CHECKPOINT_MESSAGE_LIMIT = 4000;
const TRUNCATED_MARKER = "\n[truncated for checkpoint size]";
const CHILD_ID = /^[A-Za-z0-9_-]{1,128}$/;

export interface SubagentIndexEntry {
  readonly id: string;
  readonly title: string;
  readonly role?: string | undefined;
  readonly mode?: string | undefined;
}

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

const CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";

function normalizeOrchestrationPath(value: string): string {
  const resolved = resolve(value);
  let canonical = resolved;
  try {
    canonical = realpathSync.native(resolved);
  } catch {
    canonical = resolved.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  }
  return CASE_INSENSITIVE_FS ? canonical.toLowerCase() : canonical;
}

export function sameOrchestrationDir(left: string, right: string): boolean {
  return normalizeOrchestrationPath(left) === normalizeOrchestrationPath(right);
}

function isSafeIndexRoot(dir: string): boolean {
  const resolved = resolve(dir);
  if (!existsSync(resolved) || dirname(resolved) === resolved) return false;
  try {
    if (!lstatSync(resolved).isDirectory()) return false;
  } catch {
    return false;
  }
  const blocked = [homedir(), tmpdir(), getDataDir()];
  return !blocked.some((candidate) => sameOrchestrationDir(resolved, candidate));
}

function cleanIndexEntry(value: unknown): SubagentIndexEntry | undefined {
  if (!isRecord(value) || typeof value.id !== "string" || !CHILD_ID.test(value.id)) return undefined;
  if (typeof value.title !== "string") return undefined;
  const title = value.title.replace(/\s+/g, " ").trim().slice(0, 120);
  if (!title) return undefined;
  const role = typeof value.role === "string" && value.role.trim() ? value.role.trim().slice(0, 64) : undefined;
  const mode = typeof value.mode === "string" && value.mode.trim() && value.mode !== "research" ? value.mode.trim().slice(0, 32) : undefined;
  return { id: value.id, title, ...(role ? { role } : {}), ...(mode ? { mode } : {}) };
}

function sameIndexEntry(left: SubagentIndexEntry | undefined, right: SubagentIndexEntry): boolean {
  return Boolean(left) && left!.title === right.title && left!.role === right.role && left!.mode === right.mode;
}

function parseAgentIndex(text: string): SubagentIndexEntry[] {
  const byId = new Map<string, SubagentIndexEntry>();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const entry = cleanIndexEntry(JSON.parse(line));
      if (!entry) continue;
      byId.delete(entry.id);
      byId.set(entry.id, entry);
    } catch {
    }
  }
  return [...byId.values()].slice(-MAX_INDEX_ENTRIES);
}

function formatIndexLine(entry: SubagentIndexEntry): string {
  const detail = [entry.role, entry.mode].filter(Boolean).join(" · ");
  return detail ? `- [${entry.id}] ${entry.title} (${detail})` : `- [${entry.id}] ${entry.title}`;
}

export function loadSubagentIndexBlock(dirs: readonly (string | undefined)[]): string | undefined {
  const seen = new Set<string>();
  const byId = new Map<string, SubagentIndexEntry>();
  for (const dir of dirs) {
    if (!dir?.trim()) continue;
    const key = normalizeOrchestrationPath(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    for (const entry of new OrchestrationStore(dir).readAgents()) {
      byId.delete(entry.id);
      byId.set(entry.id, entry);
    }
  }
  if (!byId.size) return undefined;
  const header = `${SUBAGENT_INDEX_PREFIX}\nRecorded subagents for this workspace (${ORCHESTRATION_DIR}/${SUBAGENT_INDEX_FILE}). IDs from another device or session may not exist in local history; start a new subagent if one is unavailable.`;
  const lines = [...byId.values()].slice(-MAX_INDEX_ENTRIES).map(formatIndexLine);
  let chars = header.length;
  const kept: string[] = [];
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (chars + line.length + 1 > MAX_INDEX_BLOCK_CHARS) break;
    kept.push(line);
    chars += line.length + 1;
  }
  if (!kept.length) return undefined;
  const omitted = kept.length < lines.length ? [`…(${lines.length - kept.length} older entries omitted; read ${ORCHESTRATION_DIR}/${SUBAGENT_INDEX_FILE})`] : [];
  return [header, ...omitted, ...kept.reverse()].join("\n");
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

  get agentsPath(): string {
    return join(this.root, SUBAGENT_INDEX_FILE);
  }

  readAgents(): readonly SubagentIndexEntry[] {
    const text = readSafeFile(this.agentsPath, MAX_AGENTS_BYTES);
    return text ? parseAgentIndex(text) : [];
  }

  recordAgent(entry: SubagentIndexEntry): void {
    if (!isSafeIndexRoot(this.targetDir)) return;
    if (existsSync(this.root) && lstatSync(this.root).isSymbolicLink()) return;
    const clean = cleanIndexEntry(entry);
    if (!clean) return;
    const previous = this.readAgents().find((item) => item.id === clean.id);
    if (sameIndexEntry(previous, clean)) return;
    appendJsonlLine(this.agentsPath, clean);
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

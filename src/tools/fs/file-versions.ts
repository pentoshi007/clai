import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ToolResult } from "../../types.js";
import { fileKey } from "../fs.js";

export type MutationTool = "fs.write" | "fs.writeMany" | "fs.edit" | "fs.replaceLines" | "fs.append" | "fs.delete";

export interface FileStamp {
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly at: bigint;
  readonly sha256?: string;
}

type FileVersion = Pick<FileStamp, "ino" | "size" | "mtimeNs" | "ctimeNs">;

interface WriteRecord {
  readonly writer: string;
  readonly at: bigint;
}

const STAMP_LIMIT = 4_096;
const WRITTEN_KEY_LIMIT = 4_096;
const WRITE_HISTORY_LIMIT = 8;
const HASHED_STAMP_MAX_BYTES = 8n * 1024n * 1024n;
const CHECKED_TOOLS: ReadonlySet<MutationTool> = new Set(["fs.write", "fs.writeMany", "fs.replaceLines", "fs.delete"]);

function trimOldest<K, V>(map: Map<K, V>, limit: number): void {
  for (const key of map.keys()) {
    if (map.size <= limit) return;
    map.delete(key);
  }
}

function sameVersion(left: FileVersion, right: FileVersion): boolean {
  return left.ino === right.ino && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function stampOf(stats: BigIntStats, sha256?: string): FileStamp {
  const { ino, size, mtimeNs, ctimeNs } = stats;
  return { ino, size, mtimeNs, ctimeNs, at: process.hrtime.bigint(), ...(sha256 ? { sha256 } : {}) };
}

function currentStats(path: string): Promise<BigIntStats | undefined> {
  return stat(path, { bigint: true }).catch(() => undefined);
}

async function fileSha256(path: string): Promise<string | undefined> {
  const bytes = await readFile(path).catch(() => undefined);
  return bytes && createHash("sha256").update(bytes).digest("hex");
}

async function writtenStamp(path: string): Promise<FileStamp | undefined> {
  const stats = await currentStats(path);
  if (!stats?.isFile()) return undefined;
  if (stats.size > HASHED_STAMP_MAX_BYTES) return stampOf(stats);
  const sha256 = await fileSha256(path);
  const settled = await currentStats(path);
  return settled && sameVersion(stats, settled) ? stampOf(settled, sha256) : undefined;
}

export class FileVersions {
  private activeWriters = 0;
  private lastWriterEndedAt = 0n;
  private readonly writes = new Map<string, readonly WriteRecord[]>();

  begin(): void {
    this.activeWriters += 1;
  }

  end(): void {
    this.activeWriters = Math.max(0, this.activeWriters - 1);
    this.lastWriterEndedAt = process.hrtime.bigint();
  }

  guarded(at: bigint | undefined): boolean {
    if (this.activeWriters > 0) return true;
    return at === undefined ? this.lastWriterEndedAt > 0n : at < this.lastWriterEndedAt;
  }

  noteWrite(key: string, writer: string): void {
    const history = [...this.writes.get(key) ?? [], { writer, at: process.hrtime.bigint() }].slice(-WRITE_HISTORY_LIMIT);
    this.writes.delete(key);
    this.writes.set(key, history);
    trimOldest(this.writes, WRITTEN_KEY_LIMIT);
  }

  writerOf(key: string): string | undefined {
    return this.writes.get(key)?.at(-1)?.writer;
  }

  writtenBetween(key: string, from: bigint, to: bigint, except: string): string | undefined {
    const history = this.writes.get(key) ?? [];
    for (let index = history.length - 1; index >= 0; index -= 1) {
      const { writer, at } = history[index]!;
      if (writer !== except && at > from && at <= to) return writer;
    }
    return undefined;
  }
}

export const fileVersions = new FileVersions();

async function descendantFiles(directory: string, limit = 10_000): Promise<string[]> {
  const found: string[] = [];
  const pending = [directory];
  while (pending.length && found.length < limit) {
    const dir = pending.pop()!;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile()) found.push(path);
      if (found.length >= limit) break;
    }
  }
  return found;
}

export class FileGuard {
  private readonly stamps = new Map<string, FileStamp>();
  private readonly pendingDeletes = new Map<string, string[]>();

  constructor(
    readonly agent: string,
    private readonly versions: FileVersions,
    private readonly journal?: { before(path: string): Promise<void>; after(path: string): Promise<void> },
  ) {}

  recordRead(path: string, before: BigIntStats, after: BigIntStats): void {
    if (sameVersion(before, after)) this.remember(fileKey(path), stampOf(after));
  }

  async beforeWrite(path: string, tool: MutationTool): Promise<string | undefined> {
    const refusal = CHECKED_TOOLS.has(tool) ? await this.staleRefusal(path, tool) : undefined;
    if (!refusal && tool === "fs.delete") {
      const current = await currentStats(path);
      if (current?.isDirectory()) this.pendingDeletes.set(fileKey(path), await descendantFiles(path));
    }
    if (!refusal) await this.journal?.before(path);
    return refusal;
  }

  async afterWrite(path: string): Promise<void> {
    const key = fileKey(path);
    this.versions.noteWrite(key, this.agent);
    const removed = this.pendingDeletes.get(key);
    this.pendingDeletes.delete(key);
    if (removed) {
      for (const child of removed) {
        if (await currentStats(child)) continue;
        const childKey = fileKey(child);
        this.versions.noteWrite(childKey, this.agent);
        this.stamps.delete(childKey);
      }
    }
    const stamp = await writtenStamp(path);
    if (stamp) this.remember(key, stamp);
    else this.stamps.delete(key);
    await this.journal?.after(path);
  }

  async editHint(path: string): Promise<string> {
    const key = fileKey(path);
    const stamp = this.stamps.get(key);
    if (!stamp || !this.versions.guarded(stamp.at)) return "";
    const current = await currentStats(path);
    if (!current || await this.unchanged(key, stamp, current, path)) return "";
    return `It changed after your last read (by ${this.changedBy(key, stamp)}).`;
  }

  private async staleDirectoryRefusal(directory: string): Promise<string | undefined> {
    for (const child of await descendantFiles(directory)) {
      const refusal = await this.staleFileRefusal(child);
      if (refusal) return refusal;
    }
    return undefined;
  }

  private async staleRefusal(path: string, tool: MutationTool): Promise<string | undefined> {
    const current = await currentStats(path);
    if (!current) {
      const key = fileKey(path);
      const stamp = this.stamps.get(key);
      if (!this.versions.guarded(stamp?.at)) return undefined;
      return stamp && this.deletedRefusal(key, stamp, path);
    }
    if (current.isDirectory()) return tool === "fs.delete" ? this.staleDirectoryRefusal(path) : undefined;
    if (!current.isFile()) return undefined;
    return this.staleFileRefusal(path, current);
  }

  private async staleFileRefusal(path: string, known?: BigIntStats): Promise<string | undefined> {
    const key = fileKey(path);
    const stamp = this.stamps.get(key);
    if (!this.versions.guarded(stamp?.at)) return undefined;
    const current = known ?? await currentStats(path);
    if (!current) return stamp && this.deletedRefusal(key, stamp, path);
    if (!current.isFile()) return undefined;
    if (!stamp) return this.unreadRefusal(key, path);
    if (await this.unchanged(key, stamp, current, path)) return undefined;
    return `Stale write refused: ${path} changed after you last read it (by ${this.changedBy(key, stamp)}). Read it again, then reapply your change.`;
  }

  private deletedRefusal(key: string, stamp: FileStamp, path: string): string | undefined {
    const writer = this.versions.writtenBetween(key, stamp.at, process.hrtime.bigint(), this.agent);
    if (!writer) return undefined;
    this.stamps.delete(key);
    return `Stale write refused: ${path} was deleted after you last read it (by ${writer}). Write it again only if it should still exist.`;
  }

  private unreadRefusal(key: string, path: string): string | undefined {
    const writer = this.versions.writerOf(key);
    if (!writer || writer === this.agent) return undefined;
    return `Read ${path} before overwriting it: ${writer} changed it in this session.`;
  }

  private async unchanged(key: string, stamp: FileStamp, current: BigIntStats, path: string): Promise<boolean> {
    if (sameVersion(stamp, current)) return true;
    if (!stamp.sha256 || await fileSha256(path) !== stamp.sha256) return false;
    this.remember(key, stampOf(current, stamp.sha256));
    return true;
  }

  private changedBy(key: string, stamp: FileStamp): string {
    return this.versions.writtenBetween(key, stamp.at, process.hrtime.bigint(), this.agent) ?? "another process";
  }

  private remember(key: string, stamp: FileStamp): void {
    this.stamps.delete(key);
    this.stamps.set(key, stamp);
    trimOldest(this.stamps, STAMP_LIMIT);
  }
}

async function checkedMutation(
  guard: FileGuard,
  path: string,
  tool: MutationTool,
  operation: () => Promise<ToolResult>,
): Promise<ToolResult> {
  const refusal = await guard.beforeWrite(path, tool);
  if (refusal) return { ok: false, exitCode: 1, output: refusal };
  const before = await currentStats(path);
  let result: ToolResult | undefined;
  try {
    result = await operation();
    return result;
  } finally {
    if (await changedSince(before, path)) await guard.afterWrite(path);
  }
}

async function changedSince(before: BigIntStats | undefined, path: string): Promise<boolean> {
  const after = await currentStats(path);
  return !before || !after || !sameVersion(before, after);
}

export function guardedMutation(
  guard: FileGuard | undefined,
  path: string,
  tool: MutationTool,
  operation: () => Promise<ToolResult>,
): Promise<ToolResult> {
  return guard ? checkedMutation(guard, path, tool, operation) : operation();
}

async function stampedRead(guard: FileGuard, path: string, read: () => Promise<ToolResult>): Promise<ToolResult> {
  const before = await currentStats(path);
  const result = await read();
  const after = result.ok && before?.isFile() ? await currentStats(path) : undefined;
  if (before && after) guard.recordRead(path, before, after);
  return result;
}

export function readWithStamp(guard: FileGuard | undefined, path: string, read: () => Promise<ToolResult>): Promise<ToolResult> {
  return guard ? stampedRead(guard, path, read) : read();
}

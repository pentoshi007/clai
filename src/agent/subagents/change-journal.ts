import { lstat, readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { buildFileChange, formatUnifiedPreview } from "../../tools/file-diff.js";
import {
  currentFile, emptyIndex, FILE_LIMIT, JournalFiles, modeDiffers, sha256,
  type CurrentFile, type JournalEntry, type JournalIndex, type JournalState, type JournalVia,
} from "./change-journal-files.js";
import { restoreJournal, revertJournal } from "./change-journal-revert.js";
import type { SubagentFileChange } from "./types.js";
import { isText, LINKED_DIRECTORIES } from "./workspace.js";

const CHILD_LIMIT = 512 * 1024 * 1024;
const STATS_LIMIT = 256 * 1024;
const PATCH_LINES = 400;
const MIB = 1024 * 1024;

export const SESSION_JOURNAL_BUDGET = 1024 * MIB;

export interface CapturedChange {
  readonly path: string;
  readonly before?: Uint8Array | undefined;
  readonly after?: Uint8Array | undefined;
  readonly mode?: number | undefined;
  readonly foreign?: boolean | undefined;
}

const EMPTY = Buffer.alloc(0);

const countable = (bytes: Buffer | undefined): bytes is Buffer => bytes !== undefined && bytes.length <= STATS_LIMIT && isText(bytes);

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

const byPath = ([left]: [string, unknown], [right]: [string, unknown]): number => left < right ? -1 : left > right ? 1 : 0;

function capturedFile(bytes: Uint8Array | undefined, mode: number | undefined): CurrentFile {
  if (!bytes) return { state: { exists: false } };
  if (bytes.length > FILE_LIMIT) return { state: { exists: true, mode, tooLarge: true } };
  return { state: { exists: true, mode, sha256: sha256(bytes) }, bytes: Buffer.from(bytes) };
}

function changeKind({ before, after }: JournalEntry): SubagentFileChange["change"] | undefined {
  if (!after) return undefined;
  if (!before.exists) return after.exists ? "added" : undefined;
  if (!after.exists) return "deleted";
  if (before.sha256 !== undefined && before.sha256 === after.sha256) return modeDiffers(before, after) ? "modified" : undefined;
  return "modified";
}

export class ChangeJournal {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly replacedBlobs: string[] = [];
  private stopped: string | undefined;
  private notice: string | undefined;

  private constructor(
    private readonly files: JournalFiles,
    private readonly root: string,
    private readonly index: JournalIndex,
    private bytes: number,
    private persisted: boolean,
    private readonly limit: number,
  ) {}

  static async open(directory: string, root: string, options: { readonly childLimit?: number } = {}): Promise<ChangeJournal> {
    const files = new JournalFiles(directory);
    const loaded = await files.loadIndex().catch(() => undefined);
    return new ChangeJournal(files, root, loaded ?? emptyIndex(), await files.blobBytes(), loaded !== undefined, options.childLimit ?? CHILD_LIMIT);
  }

  get recorded(): boolean {
    return this.persisted;
  }

  get pruned(): boolean {
    return this.index.pruned === true;
  }

  get restorable(): boolean {
    return Object.keys(this.index.reverted ?? {}).length > 0;
  }

  takeNotice(): string | undefined {
    const notice = this.notice;
    this.notice = undefined;
    return notice;
  }

  before(path: string): Promise<void> {
    return this.recording(path, async (rel) => {
      if (this.index.files[rel]) return;
      const info = await lstat(path).catch(() => undefined);
      if (info?.isDirectory()) return this.recordTree(path);
      if (!info) await this.recordCreatedDirs(dirname(path));
      await this.record(rel, "fs", await currentFile(path));
    });
  }

  after(path: string): Promise<void> {
    return this.recording(path, async (rel) => {
      for (const key of Object.keys(this.index.files)) {
        if (key === rel || key.startsWith(`${rel}/`)) await this.updateAfter(key, await currentFile(join(this.root, key)));
      }
    });
  }

  recordCaptured(via: Exclude<JournalVia, "fs">, change: CapturedChange): Promise<void> {
    return this.recording(change.path, async (rel) => {
      await this.record(rel, via, capturedFile(change.before, change.mode), change.foreign === true);
      if (!this.index.files[rel]) return;
      const mode = (await lstat(join(this.root, rel)).catch(() => undefined))?.mode;
      await this.updateAfter(rel, capturedFile(change.after, mode === undefined ? undefined : mode & 0o7777));
    });
  }

  changes(): readonly SubagentFileChange[] {
    return Object.entries(this.index.files).sort(byPath).flatMap(([path, entry]) => {
      const change = changeKind(entry);
      if (!change) return [];
      const counts = entry.additions === undefined ? {} : { additions: entry.additions, deletions: entry.deletions };
      return [Object.freeze({ path, change, ...counts })];
    });
  }

  async patch(limit: number): Promise<{ readonly patch: string; readonly truncated: boolean }> {
    let patch = "";
    for (const { path } of this.changes()) {
      patch += await this.section(path, this.index.files[path]!);
      if (patch.length > limit) return { patch: patch.slice(0, limit), truncated: true };
    }
    return { patch, truncated: false };
  }

  revert(label: string, signal?: AbortSignal): Promise<{ readonly reverted: readonly string[]; readonly kept: readonly string[] }> {
    return this.exclusive(() => revertJournal(this.target(), label, signal));
  }

  restore(label: string, signal?: AbortSignal): Promise<{ readonly restored: readonly string[]; readonly kept: readonly string[] }> {
    return this.exclusive(() => restoreJournal(this.target(), label, signal));
  }

  async deleteBudget(paths: readonly string[]): Promise<{ readonly fits: boolean; readonly bytes: number }> {
    let bytes = 0;
    for (const path of paths) {
      for (const file of await this.treeFiles(path)) bytes += (await lstat(file)).size;
    }
    return { fits: this.bytes + bytes <= this.limit, bytes };
  }

  private target() {
    return { files: this.files, root: this.root, index: this.index, save: () => this.save(), limit: this.limit };
  }

  private async save(): Promise<void> {
    await this.files.saveIndex(this.index);
    this.persisted = true;
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private recording(path: string, work: (rel: string) => Promise<void>): Promise<void> {
    const rel = this.relativePath(path);
    if (rel === undefined) return Promise.resolve();
    return this.exclusive(async () => {
      try {
        await work(rel);
        await this.save();
        await this.reclaim().catch(() => undefined);
      } catch (error) {
        this.stop(errorText(error));
        this.unrecorded(rel);
        await this.save().catch(() => undefined);
      }
    });
  }

  private relativePath(path: string): string | undefined {
    const rel = relative(this.root, resolve(path));
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
    return rel.split(sep).join("/");
  }

  private async record(rel: string, via: JournalVia, current: CurrentFile, foreign = false): Promise<void> {
    if (this.index.files[rel]) return;
    const before = this.stopped === undefined ? await this.stored(current) : undefined;
    if (!before) return this.unrecorded(rel);
    this.index.files[rel] = { before, via, ...(foreign ? { foreign: true } : {}) };
  }

  private async updateAfter(rel: string, current: CurrentFile): Promise<void> {
    const entry = this.index.files[rel]!;
    const previous = entry.after?.blob;
    entry.after = await this.stored(current) ?? current.state;
    if (previous && previous !== entry.after.blob) this.replacedBlobs.push(previous);
    const counts = await this.lineCounts(entry.before, current);
    entry.additions = counts?.additions;
    entry.deletions = counts?.deletions;
  }

  private async stored({ state, bytes }: CurrentFile): Promise<JournalState | undefined> {
    if (!bytes) return state;
    const blob = state.sha256 ?? sha256(bytes);
    if (await this.files.hasBlob(blob)) return { ...state, blob };
    if (this.bytes + bytes.length > this.limit) {
      this.stop(`the journal reached its ${Math.floor(this.limit / MIB)} MiB limit`);
      return undefined;
    }
    await this.files.putBlob(bytes);
    this.bytes += bytes.length;
    return { ...state, blob };
  }

  private async reclaim(): Promise<void> {
    const candidates = this.replacedBlobs.splice(0);
    if (!candidates.length) return;
    const referenced = this.referencedBlobs();
    for (const name of new Set(candidates)) {
      if (!referenced.has(name)) this.bytes -= await this.files.dropBlob(name);
    }
  }

  private referencedBlobs(): ReadonlySet<string> {
    const entries = Object.values(this.index.files).flatMap(({ before, after }) => [before, after]);
    const states = [...entries, ...Object.values(this.index.reverted ?? {})];
    return new Set(states.flatMap((state) => state?.blob ? [state.blob] : []));
  }

  private async lineCounts(before: JournalState, current: CurrentFile): Promise<{ additions: number; deletions: number } | undefined> {
    const after = current.state.exists ? current.bytes : EMPTY;
    const previous = before.exists ? await this.blobOf(before) : EMPTY;
    if (!countable(after) || !countable(previous)) return undefined;
    const { stats } = buildFileChange({ path: "file", before: previous.toString("utf8"), after: after.toString("utf8"), kind: "edit" });
    return { additions: stats.added, deletions: stats.removed };
  }

  private blobOf(state: JournalState): Promise<Buffer | undefined> {
    return state.blob ? this.files.getBlob(state.blob) : Promise.resolve(undefined);
  }

  private stop(reason: string): void {
    this.stopped ??= reason;
    this.index.incomplete = true;
  }

  private unrecorded(rel: string): void {
    const list = this.index.unrecorded ??= [];
    if (!list.includes(rel)) list.push(rel);
    if (this.notice !== undefined || list.length > 1) return;
    this.notice = `Not recorded for revert: ${rel} (${this.stopped ?? "journal unavailable"}). Discard keeps unrecorded files, and later new files are not recorded either.`;
  }

  private async recordCreatedDirs(start: string): Promise<void> {
    for (let dir = start; ; dir = dirname(dir)) {
      const rel = this.relativePath(dir);
      if (rel === undefined || await lstat(dir).then(() => true, () => false)) return;
      if (!this.index.dirs.includes(rel)) this.index.dirs.push(rel);
    }
  }

  private async recordTree(directory: string): Promise<void> {
    for (const file of await this.treeFiles(directory)) {
      const rel = this.relativePath(file)!;
      await this.record(rel, "fs", await currentFile(file, this.limit));
    }
  }

  private async treeFiles(directory: string): Promise<string[]> {
    const found: string[] = [];
    const pending = [directory];
    for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
      for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const path = join(dir, entry.name);
        if (entry.isDirectory() && !LINKED_DIRECTORIES.has(entry.name)) pending.push(path);
        else if (entry.isFile() && !this.index.files[this.relativePath(path) ?? ""]) found.push(path);
      }
    }
    return found.sort();
  }

  private async section(path: string, entry: JournalEntry): Promise<string> {
    const header = `--- a/${path}\n+++ b/${path}\n`;
    const [before, after] = await Promise.all([this.text(entry.before), this.text(entry.after)]);
    if (before === undefined || after === undefined) return `${header}binary or large file\n`;
    const kind = !entry.before.exists ? "create" : entry.after?.exists === false ? "delete" : "edit";
    const change = buildFileChange({ path, before, after, kind, previewMaxLines: PATCH_LINES });
    return `${header}${formatUnifiedPreview(change, { maxLines: PATCH_LINES })}\n`;
  }

  private async text(state: JournalState | undefined): Promise<string | undefined> {
    if (!state?.exists) return "";
    if (!state.blob) return undefined;
    const bytes = await this.files.getBlob(state.blob);
    return isText(bytes) ? bytes.toString("utf8") : undefined;
  }
}

export async function pruneJournals(root: string, settledOldestFirst: readonly string[], budget = SESSION_JOURNAL_BUDGET): Promise<void> {
  const names = await readdir(root).catch(() => [] as string[]);
  const sizes = new Map(await Promise.all(names.map(async (name) => [name, await new JournalFiles(join(root, name)).blobBytes()] as const)));
  let total = [...sizes.values()].reduce((sum, size) => sum + size, 0);
  for (const id of settledOldestFirst) {
    if (total <= budget) return;
    const size = sizes.get(id);
    if (!size) continue;
    await new JournalFiles(join(root, id)).prune();
    total -= size;
  }
}

import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CapturedChange } from "./change-journal.js";
import { parseRaw, type RawChange } from "./workspace.js";
import { dataDirExcludes, runGit, snapshotTree } from "./workspace-git.js";

const SLOW_SNAPSHOT_MS = 5_000;
const LARGE_UNTRACKED_BYTES = 2 * 1024 * 1024;
const LINK_MODES: ReadonlySet<string> = new Set(["120000", "160000"]);
const ABSENT = /^0+$/;

export interface ShellCapture<T> {
  readonly result: T;
  readonly changes?: readonly RawChange[];
  readonly disabled?: string;
  readonly unrecorded?: string;
}

interface Snapshot {
  readonly tree: string;
  readonly excludes: readonly string[];
  readonly ms: number;
}

interface Failure {
  readonly failure: string;
}

interface Changes {
  readonly changes: readonly RawChange[];
  readonly ms: number;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/\.$/, "");

const notRecorded = (error: unknown): Failure => ({ failure: `Edits made by this command were not recorded: ${errorText(error)}.` });

export const slowSnapshotNotice = (ms: number): string =>
  `Shell change tracking is off for this run (the snapshot took ${(ms / 1000).toFixed(1)} s). Prefer the fs tools for edits so they stay revertible.`;

async function largeUntracked(root: string, signal?: AbortSignal): Promise<string[]> {
  const listed = (await runGit(["ls-files", "-z", "--others", "--exclude-standard"], { cwd: root, signal })).stdout.toString("utf8").split("\0").filter(Boolean);
  const sizes = await Promise.all(listed.map(async (path) => (await lstat(join(root, path)).catch(() => undefined))?.size ?? 0));
  return listed.filter((_path, index) => sizes[index]! > LARGE_UNTRACKED_BYTES);
}

async function snapshot(root: string, known: readonly string[], signal?: AbortSignal): Promise<Snapshot> {
  const started = performance.now();
  const excludes = [...new Set([...known, ...dataDirExcludes(root), ...await largeUntracked(root, signal)])];
  const tree = await snapshotTree(root, excludes, signal);
  return { tree, excludes, ms: performance.now() - started };
}

async function firstSnapshot(root: string, signal?: AbortSignal): Promise<Snapshot | Failure> {
  try {
    return await snapshot(root, [], signal);
  } catch (error) {
    signal?.throwIfAborted();
    return notRecorded(error);
  }
}

async function changedBetween(root: string, before: Snapshot, after: Snapshot): Promise<RawChange[]> {
  if (before.tree === after.tree) return [];
  const raw = parseRaw((await runGit(["diff-tree", "-r", "-z", "--no-renames", "--raw", before.tree, after.tree], { cwd: root })).stdout);
  const excludedLater = new Set(after.excludes.filter((path) => !before.excludes.includes(path)));
  return raw.filter(({ path }) => !excludedLater.has(path));
}

async function secondSnapshot(root: string, before: Snapshot): Promise<Changes | Failure> {
  try {
    const after = await snapshot(root, before.excludes);
    return { changes: await changedBetween(root, before, after), ms: after.ms };
  } catch (error) {
    return notRecorded(error);
  }
}

export async function captureShellChanges<T>(input: {
  readonly root: string;
  readonly run: () => Promise<T>;
  readonly signal?: AbortSignal;
  readonly slowMs?: number;
}): Promise<ShellCapture<T>> {
  const { root, run, signal } = input;
  const slowMs = input.slowMs ?? SLOW_SNAPSHOT_MS;
  const before = await firstSnapshot(root, signal);
  if ("failure" in before) return { result: await run(), unrecorded: before.failure };
  if (before.ms > slowMs) return { result: await run(), disabled: slowSnapshotNotice(before.ms) };
  let after: Changes | Failure;
  let result: T;
  try {
    result = await run();
  } finally {
    after = await secondSnapshot(root, before);
  }
  if ("failure" in after) return { result, unrecorded: after.failure };
  return { result, changes: after.changes, ...(after.ms > slowMs ? { disabled: slowSnapshotNotice(after.ms) } : {}) };
}

export const isRegularFileChange = ({ oldMode, newMode }: RawChange): boolean => !LINK_MODES.has(oldMode) && !LINK_MODES.has(newMode);

async function checkedOut(root: string, { path, oldSha }: RawChange): Promise<Buffer | undefined> {
  if (ABSENT.test(oldSha)) return undefined;
  return (await runGit(["cat-file", "--filters", `--path=${path}`, oldSha], { cwd: root })).stdout;
}

async function leftOnDisk(absolute: string, { newSha }: RawChange): Promise<Buffer | undefined> {
  if (ABSENT.test(newSha)) return undefined;
  return readFile(absolute).catch(() => undefined);
}

export async function capturedChange(root: string, change: RawChange, foreign: boolean): Promise<CapturedChange> {
  const path = join(root, change.path);
  const [before, after] = await Promise.all([checkedOut(root, change), leftOnDisk(path, change)]);
  const mode = before ? Number.parseInt(change.oldMode, 8) & 0o7777 : undefined;
  return { path, before, after, mode, foreign };
}

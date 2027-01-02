import { chmod, mkdir, rm, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gitExecutable } from "../../os/git-executable.js";
import { fileKey, withFileMutation, writeFileAtomic } from "../../tools/fs.js";
import { fileVersions } from "../../tools/fs/file-versions.js";
import {
  currentFile, sameContent, sameState, sha256,
  type CurrentFile, type JournalEntry, type JournalFiles, type JournalIndex, type JournalState, type RevertedCopy,
} from "./change-journal-files.js";
import { isText, mergeText } from "./workspace.js";

export interface JournalTarget {
  readonly files: JournalFiles;
  readonly root: string;
  readonly index: JournalIndex;
  readonly save: () => Promise<void>;
  readonly limit?: number | undefined;
}

type Replacement = { readonly bytes: Buffer } | { readonly deleted: true };

type Outcome = "changed" | "kept" | "unchanged";

const leftState = (replacement: Replacement, mode: number | undefined): RevertedCopy["left"] =>
  "bytes" in replacement ? { exists: true, mode, sha256: sha256(replacement.bytes) } : { exists: false };

async function writeReplacement(path: string, replacement: Replacement, mode: number | undefined): Promise<void> {
  if (!("bytes" in replacement)) {
    await rm(path, { force: true });
    return;
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFileAtomic(path, replacement.bytes);
  if (mode !== undefined && process.platform !== "win32") await chmod(path, mode);
}

async function blobOf(files: JournalFiles, state: JournalState | undefined): Promise<Buffer | undefined> {
  return state?.blob ? files.getBlob(state.blob) : undefined;
}

async function mergedBefore(target: JournalTarget, entry: JournalEntry, current: CurrentFile, signal?: AbortSignal): Promise<Replacement | undefined> {
  const [before, after] = await Promise.all([blobOf(target.files, entry.before), blobOf(target.files, entry.after)]);
  const mine = current.bytes;
  if (!before || !after || !mine || !gitExecutable() || ![before, after, mine].every(isText)) return undefined;
  const merged = await mergeText(mine, after, before, "before subagent", signal);
  return merged.conflicts === 0 ? { bytes: merged.text } : undefined;
}

async function replacementFor(target: JournalTarget, entry: JournalEntry, current: CurrentFile, signal?: AbortSignal): Promise<Replacement | undefined> {
  const { before, after } = entry;
  if (before.tooLarge || !after || (current.state.exists && !current.bytes)) return undefined;
  if (!sameContent(current.state, after)) return mergedBefore(target, entry, current, signal);
  if (!before.exists) return { deleted: true };
  const bytes = await blobOf(target.files, before);
  return bytes ? { bytes } : undefined;
}

async function keepCopy(target: JournalTarget, path: string, current: CurrentFile, replacement: Replacement, mode: number | undefined): Promise<void> {
  const copies = target.index.reverted ??= {};
  if (copies[path]) return;
  const blob = current.bytes ? await target.files.putBlob(current.bytes) : undefined;
  copies[path] = { exists: current.state.exists, mode: current.state.mode, blob, left: leftState(replacement, mode) };
  await target.save();
}

async function revertPath(target: JournalTarget, path: string, absolute: string, signal?: AbortSignal): Promise<Outcome> {
  const entry = target.index.files[path]!;
  if (entry.foreign) return "kept";
  const current = await currentFile(absolute, target.limit);
  if (sameState(current.state, entry.before)) return "unchanged";
  const replacement = await replacementFor(target, entry, current, signal);
  if (!replacement) return "kept";
  if ("bytes" in replacement && sameState(current.state, { exists: true, mode: entry.before.mode, sha256: sha256(replacement.bytes) })) return "unchanged";
  await keepCopy(target, path, current, replacement, entry.before.mode);
  await writeReplacement(absolute, replacement, entry.before.mode);
  return "changed";
}

async function removeCreatedDirs(target: JournalTarget): Promise<void> {
  const deepestFirst = [...target.index.dirs].sort((left, right) => right.split("/").length - left.split("/").length);
  for (const dir of deepestFirst) await rmdir(join(target.root, dir)).catch(() => undefined);
}

export async function revertJournal(target: JournalTarget, label: string, signal?: AbortSignal): Promise<{ reverted: string[]; kept: string[] }> {
  const reverted: string[] = [];
  const kept = [...(target.index.unrecorded ?? [])];
  for (const path of Object.keys(target.index.files).sort()) {
    signal?.throwIfAborted();
    const absolute = join(target.root, path);
    const outcome = await withFileMutation(absolute, () => revertPath(target, path, absolute, signal));
    if (outcome === "kept") kept.push(path);
    if (outcome !== "changed") continue;
    reverted.push(path);
    fileVersions.noteWrite(fileKey(absolute), label);
  }
  await removeCreatedDirs(target);
  return { reverted, kept };
}

async function restorePath(target: JournalTarget, copy: RevertedCopy, absolute: string): Promise<Outcome> {
  const current = await currentFile(absolute, target.limit);
  if (!sameContent(current.state, copy.left)) return "kept";
  const bytes = await blobOf(target.files, copy);
  if (copy.exists && !bytes) return "kept";
  await writeReplacement(absolute, bytes ? { bytes } : { deleted: true }, copy.mode);
  return "changed";
}

export async function restoreJournal(target: JournalTarget, label: string, signal?: AbortSignal): Promise<{ restored: string[]; kept: string[] }> {
  const restored: string[] = [];
  const kept: string[] = [];
  const remaining: Record<string, RevertedCopy> = {};
  for (const [path, copy] of Object.entries(target.index.reverted ?? {}).sort(([left], [right]) => left < right ? -1 : 1)) {
    signal?.throwIfAborted();
    const absolute = join(target.root, path);
    const outcome = await withFileMutation(absolute, () => restorePath(target, copy, absolute));
    if (outcome === "kept") {
      kept.push(path);
      remaining[path] = copy;
    }
    if (outcome !== "changed") continue;
    restored.push(path);
    fileVersions.noteWrite(fileKey(absolute), label);
  }
  target.index.reverted = Object.keys(remaining).length ? remaining : undefined;
  await target.save();
  return { restored, kept };
}

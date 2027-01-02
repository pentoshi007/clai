import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import {
  open,
  readFile,
  unlink,
  rename,
  mkdir,
  stat,
  chmod,
} from "node:fs/promises";
import { join, dirname, basename, relative, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import type { ToolResult } from "../types.js";
import { getConfig } from "../store/config.js";
import { safeCwd } from "../os/cwd.js";
import { foldPathCase } from "../os/case-folding.js";
import { getActiveProjectRoot } from "../agent/project-root.js";
import { buildFileChange } from "./file-diff.js";
import { describeWrite, writeWholeFile, type MutationOptions } from "./fs/mutations.js";
import { guardedMutation } from "./fs/file-versions.js";
import { ensureWriteAllowed } from "./fs/internals.js";
import { resolvePath } from "./fs/internals-2.js";
export { fsRead } from "./fs/read.js";
export { fsAppend, fsDelete, fsEdit, fsWriteMany } from "./fs/mutations.js";

let atomicWriteCounter = 0;
const fileMutationLanes = new Map<string, Promise<void>>();
const RETRYABLE_FS_CODES = new Set(["EAGAIN", "EBUSY", "EMFILE", "ENFILE", "EPERM"]);

function mutationTarget(path: string): string {
  return canonicalizeForContainment(path) ?? path;
}

export function fileKey(path: string): string {
  return foldPathCase(canonicalizeForContainment(path) ?? resolve(path));
}

async function withFileMutationKey<T>(
  key: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = fileMutationLanes.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  fileMutationLanes.set(key, current);
  await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
    if (fileMutationLanes.get(key) === current) fileMutationLanes.delete(key);
  }
}

export function withFileMutation<T>(
  path: string,
  operation: () => Promise<T>,
): Promise<T> {
  return withFileMutationKey(fileKey(path), operation);
}

export async function withFileMutations<T>(
  paths: readonly string[],
  operation: () => Promise<T>,
): Promise<T> {
  const keys = [...new Set(paths.map(fileKey))].sort((left, right) => (left < right ? -1 : 1));
  const nested = keys.reduceRight<() => Promise<T>>(
    (inner, key) => () => withFileMutationKey(key, inner),
    operation,
  );
  return nested();
}

function retryableFsError(error: unknown): boolean {
  const code =
    error && typeof error === "object" && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
  return RETRYABLE_FS_CODES.has(code);
}

async function writeFileAtomicAttempt(
  path: string,
  contents: string | Uint8Array,
): Promise<void> {
  const resolved = mutationTarget(path);
  const priorMode = await stat(resolved)
    .then((st) => st.mode & 0o7777)
    .catch(() => undefined);
  atomicWriteCounter += 1;
  const unique = `${process.pid}-${Date.now().toString(36)}-${atomicWriteCounter}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  const tempPath = join(
    dirname(resolved),
    `.${basename(resolved)}.clai-${unique}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(tempPath, "wx", priorMode ?? 0o644);
    await handle.writeFile(contents);
    await handle.sync();
    await handle.close();
    handle = undefined;
    if (priorMode !== undefined) await chmod(tempPath, priorMode);
    await rename(tempPath, resolved);
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined);
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

export async function writeFileAtomic(
  resolved: string,
  contents: string | Uint8Array,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await writeFileAtomicAttempt(resolved, contents);
      return;
    } catch (error) {
      if (attempt >= 3 || !retryableFsError(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 15 * 2 ** attempt));
    }
  }
}

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith("~\\")) {
    return resolve(homedir(), path.slice(2));
  }
  return path;
}

export function pathInsideSandbox(
  resolvedPath: string,
  mode: "read" | "write",
): boolean {
  const roots = [
    ...getConfig().sandboxRoots.map((root) => resolve(expandHome(root))),
    safeCwd(),
    tmpdir(),
  ];
  if (mode === "read") {
    roots.push(homedir());
  }
  return roots.some((root) => {
    const rel = relative(root, resolvedPath);
    return (
      rel === "" || (!rel.startsWith("..") && !resolve(rel).startsWith(".."))
    );
  });
}

function isUnderRoot(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return (
    rel === "" || (!rel.startsWith("..") && !resolve(rel).startsWith(".."))
  );
}

type CanonicalStep =
  | { readonly done: true; readonly path: string | undefined }
  | { readonly done: false; readonly cursor: string; readonly suffix: readonly string[] };

function missingEntry(error: unknown): boolean {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
}

function followLink(cursor: string, suffix: readonly string[]): CanonicalStep {
  try {
    return { done: true, path: resolve(realpathSync.native(cursor), ...suffix) };
  } catch (error) {
    if (!missingEntry(error)) return { done: true, path: undefined };
  }
  const linkedPath = readlinkSync(cursor);
  if (linkedPath.split(/[\\/]/).includes("..")) return { done: true, path: undefined };
  return { done: false, cursor: resolve(resolve(dirname(cursor), linkedPath), ...suffix), suffix: [] };
}

function canonicalStep(cursor: string, suffix: readonly string[]): CanonicalStep {
  try {
    if (lstatSync(cursor).isSymbolicLink()) return followLink(cursor, suffix);
    return { done: true, path: resolve(realpathSync.native(cursor), ...suffix) };
  } catch (error) {
    const parent = dirname(cursor);
    if (!missingEntry(error) || parent === cursor) return { done: true, path: undefined };
    return { done: false, cursor: parent, suffix: [basename(cursor), ...suffix] };
  }
}

export function canonicalizeForContainment(path: string): string | undefined {
  let step: CanonicalStep = { done: false, cursor: resolve(path), suffix: [] };
  const visited = new Set<string>();
  while (!step.done) {
    if (visited.has(step.cursor)) return undefined;
    visited.add(step.cursor);
    step = canonicalStep(step.cursor, step.suffix);
  }
  return step.path;
}

export function isOutsideActiveFolder(resolvedPath: string): boolean {
  const root = canonicalizeForContainment(getActiveProjectRoot() ?? safeCwd());
  const target = canonicalizeForContainment(resolvedPath);
  return !root || !target || !isUnderRoot(root, target);
}

export function isOutsideWorkingDirectory(resolvedPath: string): boolean {
  const target = canonicalizeForContainment(resolvedPath);
  if (!target) return true;
  const cwd = canonicalizeForContainment(safeCwd());
  if (cwd && isUnderRoot(cwd, target)) return false;
  const projectRoot = getActiveProjectRoot();
  const canonicalProject = projectRoot
    ? canonicalizeForContainment(projectRoot)
    : undefined;
  if (canonicalProject && isUnderRoot(canonicalProject, target)) return false;
  const canonicalTmp = canonicalizeForContainment(tmpdir());
  if (canonicalTmp && isUnderRoot(canonicalTmp, target)) return false;
  return true;
}

export function resolveFsToolPath(path: string): string {
  return resolvePath(path);
}

export interface FsReadOptions {
  signal?: AbortSignal | undefined;
  maxBytes?: number | undefined;
  confirmed?: boolean | undefined;
  offset?: number | undefined;
  limit?: number | undefined;
  startLine?: number | undefined;
  endLine?: number | undefined;
  pattern?: string | undefined;
  context?: number | undefined;
  maxMatches?: number | undefined;
  caseInsensitive?: boolean | undefined;
}

async function writeFileWithReceipt(resolved: string, content: string): Promise<ToolResult> {
  const { before, existed } = await writeWholeFile(resolved, content);
  const change = buildFileChange({
    path: resolved,
    before,
    after: content,
    kind: existed ? "overwrite" : "create",
  });
  const verb = existed ? "Wrote" : "Created";
  return {
    ok: true,
    output: describeWrite(resolved, content, verb),
    fileChanges: [change],
  };
}

export async function fsWrite(
  path: string,
  content: string,
  options: MutationOptions = {},
): Promise<ToolResult> {
  const resolved = ensureWriteAllowed(path, options.confirmed);
  return withFileMutation(resolved, () => guardedMutation(options.fileGuard, resolved, "fs.write",
    () => writeFileWithReceipt(resolved, content)));
}

async function replaceLinesInFile(
  resolved: string,
  startLine: number,
  endLine: number,
  content: string,
): Promise<ToolResult> {
  const original = await readFile(resolved, "utf8");
  const newline = original.includes("\r\n") ? "\r\n" : "\n";
  const hadFinalNewline = original.endsWith("\n");
  const lines = original.split(/\r?\n/);
  if (hadFinalNewline) lines.pop();
  if (endLine > lines.length) {
    return {
      ok: false,
      output: `fs.replaceLines range ${startLine}-${endLine} exceeds ${lines.length} lines`,
      exitCode: 1,
    };
  }
  const replacement = content === "" ? [] : content.split(/\r?\n/);
  if (replacement.at(-1) === "") replacement.pop();
  lines.splice(startLine - 1, endLine - startLine + 1, ...replacement);
  const next = lines.join(newline) + (hadFinalNewline ? newline : "");
  await writeFileAtomic(resolved, next);
  const verb =
    content === ""
      ? `Deleted lines ${startLine}-${endLine} in`
      : `Replaced lines ${startLine}-${endLine} in`;
  const change = buildFileChange({
    path: resolved,
    before: original,
    after: next,
    kind: "edit",
  });
  return {
    ok: true,
    output: describeWrite(resolved, next, verb),
    fileChanges: [change],
  };
}

export async function fsReplaceLines(
  path: string,
  startLine: number,
  endLine: number,
  content: string,
  options: MutationOptions = {},
): Promise<ToolResult> {
  const resolved = ensureWriteAllowed(path, options.confirmed);
  if (
    !Number.isInteger(startLine) ||
    !Number.isInteger(endLine) ||
    startLine < 1 ||
    endLine < startLine
  ) {
    return {
      ok: false,
      output:
        "fs.replaceLines requires integers with 1 <= startLine <= endLine",
      exitCode: 1,
    };
  }
  return withFileMutation(resolved, () => guardedMutation(options.fileGuard, resolved, "fs.replaceLines",
    () => replaceLinesInFile(resolved, startLine, endLine, content)));
}

export interface FileWrite {
  path: string;
  content: string;
}

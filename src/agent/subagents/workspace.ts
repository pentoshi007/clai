import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { getDataDir } from "../../store/paths.js";
import type { SubagentFileChange, SubagentIntegration, SubagentWorkspace } from "./types.js";

const LINKED_DIRECTORIES = new Set(["node_modules", ".venv", "venv", "vendor", "bower_components", ".bundle", "Pods"]);
const COPIED_FILE = /^\.env(?:\.[\w.-]+)?$/;
const MAX_LINKS = 256;
const MAX_COPIED_BYTES = 1024 * 1024;
const PATCH_LIMIT = 16_000;
const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: "clai", GIT_AUTHOR_EMAIL: "clai@localhost",
  GIT_COMMITTER_NAME: "clai", GIT_COMMITTER_EMAIL: "clai@localhost",
};

interface GitResult { readonly stdout: Buffer; readonly code: number }

interface GitOptions {
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly allowCodes?: readonly number[] | undefined;
  readonly input?: Buffer | undefined;
}

const PLATFORM_ARGS: readonly string[] = process.platform === "win32" ? ["-c", "core.longpaths=true"] : [];

function runGit(args: readonly string[], options: GitOptions): Promise<GitResult> {
  return new Promise((resolvePromise, reject) => {
    const child = execFile("git", [...PLATFORM_ARGS, ...args], {
      cwd: options.cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", ...options.env },
      encoding: "buffer",
      maxBuffer: 256 * 1024 * 1024,
      windowsHide: true,
      ...(options.signal ? { signal: options.signal } : {}),
    }, (error, stdout, stderr) => {
      const code = error && typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : error ? -1 : 0;
      if (!error || options.allowCodes?.includes(code)) {
        resolvePromise({ stdout, code });
        return;
      }
      const detail = Buffer.isBuffer(stderr) ? stderr.toString("utf8").trim() : "";
      reject(options.signal?.aborted ? options.signal.reason : new Error(`git ${args[0]} failed${detail ? `: ${detail.slice(0, 600)}` : ""}`));
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(options.input);
  });
}

const git = async (args: readonly string[], options: GitOptions): Promise<string> =>
  (await runGit(args, options)).stdout.toString("utf8").trim();

export function subagentWorktreeRoot(): string {
  return join(getDataDir(), "worktrees");
}

async function gitToplevel(cwd: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    const top = await git(["rev-parse", "--show-toplevel"], { cwd, signal });
    if (!top) return undefined;
    const bare = await git(["rev-parse", "--is-bare-repository"], { cwd, signal });
    return bare === "true" ? undefined : await realpath(top);
  } catch (error) {
    signal?.throwIfAborted();
    void error;
    return undefined;
  }
}

async function indexPath(top: string, signal?: AbortSignal): Promise<string> {
  const path = await git(["rev-parse", "--git-path", "index"], { cwd: top, signal });
  return isAbsolute(path) ? path : resolve(top, path);
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

async function snapshotTree(top: string, excludes: readonly string[], signal?: AbortSignal): Promise<string> {
  const scratch = join(subagentWorktreeRoot(), ".index");
  await mkdir(scratch, { recursive: true });
  const index = join(scratch, randomUUID());
  try {
    const seed = await indexPath(top, signal);
    if (await exists(seed)) {
      const seedTimeSeconds = Number((await stat(seed, { bigint: true })).mtimeNs / 1_000_000_000n);
      await copyFile(seed, index);
      await utimes(index, seedTimeSeconds, seedTimeSeconds);
    }
    const env = { GIT_INDEX_FILE: index };
    await git(["add", "-A", "--", ".", ...excludes.map((path) => `:(exclude,literal)${path}`)], { cwd: top, env, signal });
    return await git(["write-tree"], { cwd: top, env, signal });
  } finally {
    await rm(index, { force: true }).catch(() => undefined);
  }
}

async function linkDependencies(top: string, checkout: string, signal?: AbortSignal): Promise<string[]> {
  const listed = (await runGit(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], { cwd: top, signal }))
    .stdout.toString("utf8").split("\0").filter(Boolean);
  const linked: string[] = [];
  for (const entry of listed) {
    if (linked.length >= MAX_LINKS) break;
    signal?.throwIfAborted();
    const directory = entry.endsWith("/");
    const path = directory ? entry.slice(0, -1) : entry;
    const name = basename(path);
    const source = join(top, path);
    const target = join(checkout, path);
    try {
      if (directory && LINKED_DIRECTORIES.has(name)) {
        if (await exists(target)) continue;
        await mkdir(dirname(target), { recursive: true });
        await symlink(source, target, process.platform === "win32" ? "junction" : "dir");
        linked.push(path);
      } else if (!directory && COPIED_FILE.test(name) && (await stat(source)).size <= MAX_COPIED_BYTES) {
        if (await exists(target)) continue;
        await mkdir(dirname(target), { recursive: true });
        await copyFile(source, target);
      }
    } catch {
    }
  }
  return linked;
}

export async function prepareSubagentWorkspace(input: {
  readonly id: string;
  readonly cwd: string;
  readonly signal?: AbortSignal | undefined;
}): Promise<SubagentWorkspace> {
  const cwd = await realpath(input.cwd);
  const top = await gitToplevel(cwd, input.signal);
  if (!top) return Object.freeze({ isolation: "shared", source: cwd, checkout: cwd, cwd });
  const dataRel = relative(top, getDataDir());
  const excludes = dataRel && !dataRel.startsWith("..") && !isAbsolute(dataRel) ? [dataRel.split(sep).join("/")] : [];
  const tree = await snapshotTree(top, excludes, input.signal);
  const head = await git(["rev-parse", "--verify", "--quiet", "HEAD"], { cwd: top, signal: input.signal, allowCodes: [1] });
  const base = await git(["commit-tree", tree, ...(head ? ["-p", head] : []), "-m", `clai subagent ${input.id} base`], {
    cwd: top, env: GIT_IDENTITY, signal: input.signal,
  });
  const checkout = join(subagentWorktreeRoot(), createHash("sha256").update(top).digest("hex").slice(0, 12), input.id.replace(/-/g, "").slice(0, 12));
  await rm(checkout, { recursive: true, force: true });
  await mkdir(dirname(checkout), { recursive: true });
  await git(["worktree", "add", "--detach", "--quiet", checkout, base], { cwd: top, signal: input.signal });
  try {
    const linked = await linkDependencies(top, checkout, input.signal);
    const rel = relative(top, cwd);
    return Object.freeze({
      isolation: "worktree", source: top, checkout, base,
      cwd: rel ? join(checkout, rel) : checkout,
      linked: Object.freeze(linked),
    });
  } catch (error) {
    await removeSubagentWorkspace({ isolation: "worktree", source: top, checkout, cwd: checkout, base }).catch(() => undefined);
    throw error;
  }
}

const insidePath = (root: string, path: string): string | undefined => {
  const rel = relative(root, path);
  return rel === "" ? "" : rel.startsWith("..") || isAbsolute(rel) ? undefined : rel;
};

export function workspacePath(workspace: SubagentWorkspace, path: string): string {
  const absolute = resolve(workspace.cwd, path);
  if (workspace.isolation === "shared") return absolute;
  if (insidePath(workspace.checkout, absolute) !== undefined) return absolute;
  const rel = insidePath(workspace.source, absolute);
  return rel === undefined ? absolute : join(workspace.checkout, rel);
}

export function sourcePath(workspace: SubagentWorkspace, path: string): string | undefined {
  const absolute = resolve(path);
  const rel = insidePath(workspace.checkout, absolute);
  return rel === undefined ? undefined : rel ? join(workspace.source, rel) : workspace.source;
}

export function isLinkedPath(workspace: SubagentWorkspace, path: string): boolean {
  const rel = insidePath(workspace.checkout, resolve(path));
  if (rel === undefined || !workspace.linked?.length) return false;
  const normalized = rel.split(sep).join("/");
  return workspace.linked.some((linked) => normalized === linked || normalized.startsWith(`${linked}/`));
}

function replaceRoot(command: string, from: string, to: string): string {
  const variants = [...new Set([from, from.replace(/\\/g, "/")])].sort((a, b) => b.length - a.length);
  let rewritten = command;
  for (const variant of variants) {
    if (!rewritten.includes(variant)) continue;
    const escaped = variant.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const target = variant.includes("\\") ? to : to.replace(/\\/g, "/");
    const pattern = new RegExp(`${escaped}(?=$|[\\\\/\\s"'\`;&|)<>:])`, "g" + (process.platform === "win32" ? "i" : ""));
    rewritten = rewritten.replace(pattern, (match: string, offset: number, text: string) => text.startsWith(target, offset) ? match : target);
  }
  return rewritten;
}

export function rewriteWorkspaceCommand(workspace: SubagentWorkspace, command: string): string {
  return workspace.isolation === "shared" ? command : replaceRoot(command, workspace.source, workspace.checkout);
}

export function sourceWorkspaceCommand(workspace: SubagentWorkspace, command: string): string {
  return workspace.isolation === "shared" ? command : replaceRoot(command, workspace.checkout, workspace.source);
}

interface RawChange {
  readonly path: string;
  readonly oldMode: string;
  readonly newMode: string;
  readonly oldSha: string;
  readonly newSha: string;
  readonly status: string;
}

function parseRaw(output: Buffer): RawChange[] {
  const fields = output.toString("utf8").split("\0");
  const changes: RawChange[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const header = fields[index]!;
    const path = fields[index + 1]!;
    const match = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])/.exec(header);
    if (match && path) changes.push({ oldMode: match[1]!, newMode: match[2]!, oldSha: match[3]!, newSha: match[4]!, status: match[5]!, path });
  }
  return changes;
}

interface CapturedChanges {
  readonly tree: string;
  readonly raw: readonly RawChange[];
  readonly files: readonly SubagentFileChange[];
  readonly patch: string;
  readonly patchTruncated: boolean;
}

async function captureChanges(workspace: SubagentWorkspace, signal?: AbortSignal): Promise<CapturedChanges> {
  if (workspace.isolation !== "worktree" || !workspace.base) throw new Error("Workspace has no isolated checkout");
  const tree = await snapshotTree(workspace.checkout, workspace.linked ?? [], signal);
  const range = [workspace.base, tree];
  const raw = parseRaw((await runGit(["diff-tree", "-r", "-z", "--no-renames", "--raw", ...range], { cwd: workspace.checkout, signal })).stdout);
  const counts = new Map<string, { additions?: number; deletions?: number }>();
  for (const line of (await runGit(["diff-tree", "-r", "-z", "--no-renames", "--numstat", ...range], { cwd: workspace.checkout, signal })).stdout.toString("utf8").split("\0")) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(line);
    if (match) counts.set(match[3]!, match[1] === "-" ? {} : { additions: Number(match[1]), deletions: Number(match[2]) });
  }
  const files = raw.filter((change) => change.oldMode !== "160000" && change.newMode !== "160000").map((change) => Object.freeze({
    path: change.path,
    change: change.status === "A" ? "added" as const : change.status === "D" ? "deleted" as const : "modified" as const,
    ...counts.get(change.path),
  }));
  const fullPatch = raw.length
    ? (await runGit(["diff-tree", "-r", "-p", "--no-renames", "--no-color", "--no-ext-diff", ...range], { cwd: workspace.checkout, signal })).stdout.toString("utf8")
    : "";
  const patchTruncated = fullPatch.length > PATCH_LIMIT;
  return { tree, raw, files, patch: patchTruncated ? fullPatch.slice(0, PATCH_LIMIT) : fullPatch, patchTruncated };
}

async function blob(workspace: SubagentWorkspace, sha: string, signal?: AbortSignal): Promise<Buffer> {
  return (await runGit(["cat-file", "blob", sha], { cwd: workspace.source, signal })).stdout;
}

async function smudged(workspace: SubagentWorkspace, path: string, sha: string, signal?: AbortSignal): Promise<Buffer> {
  return (await runGit(["cat-file", "--filters", `--path=${path}`, sha], { cwd: workspace.source, signal })).stdout;
}

async function storeBlob(workspace: SubagentWorkspace, content: Buffer, signal?: AbortSignal): Promise<string> {
  return git(["hash-object", "-w", "--stdin", "--no-filters"], { cwd: workspace.source, signal, input: content });
}

type MainState = { readonly kind: "missing" } | { readonly kind: "directory" } | { readonly kind: "entry"; readonly sha: string; readonly link: boolean };

async function mainState(workspace: SubagentWorkspace, path: string, signal?: AbortSignal): Promise<MainState> {
  const target = join(workspace.source, path);
  let info;
  try {
    info = await lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return { kind: "missing" };
    throw error;
  }
  if (info.isDirectory()) return { kind: "directory" };
  if (info.isSymbolicLink()) {
    const sha = await git(["hash-object", "--stdin", "--no-filters"], { cwd: workspace.source, signal, input: Buffer.from(await readlink(target)) });
    return { kind: "entry", sha, link: true };
  }
  return { kind: "entry", sha: await git(["hash-object", "-w", `--path=${path}`, "--", target], { cwd: workspace.source, signal }), link: false };
}

const isText = (value: Buffer): boolean => !value.subarray(0, 8192).includes(0);

async function mergeText(ours: Buffer, base: Buffer, theirs: Buffer, label: string, signal?: AbortSignal): Promise<{ text: Buffer; conflicts: number }> {
  const scratch = await mkdtemp(join(tmpdir(), "clai-merge-"));
  try {
    const [oursPath, basePath, theirsPath] = ["main", "base", "subagent"].map((name) => join(scratch, name)) as [string, string, string];
    await Promise.all([writeFile(oursPath, ours), writeFile(basePath, base), writeFile(theirsPath, theirs)]);
    const result = await runGit(["merge-file", "-p", "-L", "main", "-L", "base", "-L", label, oursPath, basePath, theirsPath], {
      cwd: scratch, signal, allowCodes: Array.from({ length: 127 }, (_, index) => index + 1),
    });
    return { text: result.stdout, conflicts: result.code };
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}

interface PlannedWrite {
  readonly path: string;
  readonly content?: Buffer | null | undefined;
  readonly symlink: boolean;
  readonly executable?: boolean | undefined;
}

async function applyWrite(plan: PlannedWrite): Promise<void> {
  if (plan.content === null) {
    await rm(plan.path, { force: true });
    return;
  }
  if (plan.content !== undefined) {
    await mkdir(dirname(plan.path), { recursive: true });
    const info = await lstat(plan.path).catch(() => undefined);
    if (info?.isSymbolicLink() || (plan.symlink && info)) await unlink(plan.path);
    if (plan.symlink) {
      try {
        await symlink(plan.content.toString("utf8"), plan.path);
        return;
      } catch {
      }
    }
    await writeFile(plan.path, plan.content);
  }
  if (plan.executable !== undefined && process.platform !== "win32") {
    const mode = (await stat(plan.path)).mode;
    await chmod(plan.path, plan.executable ? mode | 0o111 : mode & ~0o111);
  }
}

export async function integrateSubagentWorkspace(workspace: SubagentWorkspace, options: {
  readonly label: string;
  readonly force?: boolean | undefined;
  readonly hold?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<SubagentIntegration> {
  if (workspace.isolation === "shared") return Object.freeze({ status: "direct", files: Object.freeze([]) });
  if (!(await exists(workspace.checkout))) {
    return Object.freeze({ status: "failed", files: Object.freeze([]), detail: "The isolated checkout no longer exists; its changes cannot be integrated." });
  }
  const captured = await captureChanges(workspace, options.signal);
  const summary = { files: Object.freeze(captured.files), patch: captured.patch || undefined, patchTruncated: captured.patchTruncated || undefined };
  if (!captured.raw.length) return Object.freeze({ status: "none", ...summary });
  if (options.hold) return Object.freeze({ status: "held", ...summary });
  const plans: PlannedWrite[] = [];
  const conflicts: string[] = [];
  const markers: string[] = [];
  const skipped: string[] = [];
  for (const change of captured.raw) {
    options.signal?.throwIfAborted();
    if (change.oldMode === "160000" || change.newMode === "160000") {
      skipped.push(change.path);
      continue;
    }
    const target = join(workspace.source, change.path);
    const baseSha = change.status === "A" ? undefined : change.oldSha;
    const childSha = change.status === "D" ? undefined : change.newSha;
    const symlinkChange = change.newMode === "120000" || change.oldMode === "120000";
    const executable = change.status === "D" || symlinkChange || change.oldMode === change.newMode ? undefined : change.newMode === "100755";
    const plan = async (sha: string | undefined): Promise<PlannedWrite> => ({
      path: target, symlink: change.newMode === "120000", executable,
      content: sha === undefined ? null : change.newMode === "120000" ? await blob(workspace, sha, options.signal) : await smudged(workspace, change.path, sha, options.signal),
    });
    const ours = await mainState(workspace, change.path, options.signal);
    if (ours.kind === "directory") {
      conflicts.push(change.path);
      continue;
    }
    const oursSha = ours.kind === "missing" ? undefined : ours.sha;
    if (oursSha === childSha) {
      if (executable !== undefined && childSha !== undefined) plans.push({ path: target, symlink: false, executable });
      continue;
    }
    if (oursSha === baseSha) {
      plans.push(await plan(childSha));
      continue;
    }
    if (!symlinkChange && oursSha && baseSha && childSha && ours.kind === "entry" && !ours.link) {
      const [mine, base, theirs] = await Promise.all([oursSha, baseSha, childSha].map((sha) => blob(workspace, sha, options.signal)));
      if (isText(mine!) && isText(base!) && isText(theirs!)) {
        const merged = await mergeText(mine!, base!, theirs!, options.label, options.signal);
        if (merged.conflicts === 0 || options.force) {
          if (merged.conflicts) {
            conflicts.push(change.path);
            markers.push(change.path);
          }
          plans.push(await plan(await storeBlob(workspace, merged.text, options.signal)));
          continue;
        }
      }
    }
    conflicts.push(change.path);
  }
  const detail = skipped.length ? `Submodule pointer changes were not integrated: ${skipped.join(", ")}` : undefined;
  if (conflicts.length && !options.force) {
    return Object.freeze({ status: "conflict", ...summary, conflicts: Object.freeze(conflicts), ...(detail ? { detail } : {}) });
  }
  for (const write of plans) await applyWrite(write);
  const unresolved = conflicts.filter((path) => !markers.includes(path));
  const notes = [detail, unresolved.length ? `Kept the main version of binary or structural conflicts: ${unresolved.join(", ")}` : undefined].filter(Boolean).join(" ");
  return Object.freeze({
    status: "applied", ...summary,
    ...(conflicts.length ? { conflicts: Object.freeze(conflicts) } : {}),
    ...(markers.length ? { markers: Object.freeze(markers) } : {}),
    ...(notes ? { detail: notes } : {}),
  });
}

export async function removeSubagentWorkspace(workspace: SubagentWorkspace): Promise<void> {
  if (workspace.isolation !== "worktree") return;
  for (const linked of workspace.linked ?? []) await unlink(join(workspace.checkout, linked)).catch(() => undefined);
  await git(["worktree", "remove", "--force", workspace.checkout], { cwd: workspace.source }).catch(() => undefined);
  await rm(workspace.checkout, { recursive: true, force: true }).catch(() => undefined);
  await git(["worktree", "prune"], { cwd: workspace.source }).catch(() => undefined);
}

export async function workspaceAvailable(workspace: SubagentWorkspace): Promise<boolean> {
  return workspace.isolation === "shared" ? exists(workspace.cwd) : exists(workspace.checkout);
}

const STALE_WORKTREE_MS = 7 * 24 * 60 * 60 * 1000;
const STALE_INDEX_MS = 24 * 60 * 60 * 1000;

async function commonGitDir(checkout: string): Promise<string | undefined> {
  try {
    const pointer = /^gitdir:\s*(.+)$/m.exec(await readFile(join(checkout, ".git"), "utf8"))?.[1]?.trim();
    return pointer ? dirname(dirname(resolve(checkout, pointer))) : undefined;
  } catch {
    return undefined;
  }
}

export async function sweepSubagentWorktrees(keep: ReadonlySet<string>, now = Date.now()): Promise<void> {
  const root = subagentWorktreeRoot();
  let repositories: string[];
  try {
    repositories = await readdir(root);
  } catch {
    return;
  }
  for (const repository of repositories) {
    const directory = join(root, repository);
    let entries: string[];
    try {
      entries = await readdir(directory);
    } catch {
      continue;
    }
    const ttl = repository === ".index" ? STALE_INDEX_MS : STALE_WORKTREE_MS;
    for (const entry of entries) {
      const path = join(directory, entry);
      if (keep.has(path)) continue;
      try {
        if (now - (await lstat(path)).mtimeMs < ttl) continue;
        const common = repository === ".index" ? undefined : await commonGitDir(path);
        await rm(path, { recursive: true, force: true });
        if (common) await git(["--git-dir", common, "worktree", "prune"], { cwd: tmpdir() }).catch(() => undefined);
      } catch {
      }
    }
  }
}

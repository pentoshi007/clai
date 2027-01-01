import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { copyFile, lstat, mkdir, realpath, rm, stat, utimes } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { gitExecutable } from "../../os/git-executable.js";
import { getDataDir } from "../../store/paths.js";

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
  readonly skipHooks?: boolean | undefined;
}

const PLATFORM_ARGS: readonly string[] = process.platform === "win32" ? ["-c", "core.longpaths=true"] : [];
const REPOSITORY_VARIABLES: ReadonlySet<string> = new Set([
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_PREFIX", "GIT_QUARANTINE_PATH",
]);

const gitMissing = (operation: string): Error => new Error(`${operation} failed: git is not installed`);

function gitEnvironment(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const inherited = Object.entries(process.env).filter(([name]) => !REPOSITORY_VARIABLES.has(name.toUpperCase()));
  return { ...Object.fromEntries(inherited), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", ...extra };
}

let hooklessDirectory: string | undefined;

function hookArgs(skipHooks: boolean | undefined): readonly string[] {
  if (!skipHooks) return [];
  hooklessDirectory ??= join(subagentWorktreeRoot(), ".no-hooks");
  mkdirSync(hooklessDirectory, { recursive: true });
  return ["-c", `core.hooksPath=${hooklessDirectory}`];
}

export function runGit(args: readonly string[], options: GitOptions): Promise<GitResult> {
  const executable = gitExecutable();
  if (!executable) return Promise.reject(gitMissing(`git ${args[0]}`));
  return new Promise((resolvePromise, reject) => {
    const child = execFile(executable, [...PLATFORM_ARGS, ...hookArgs(options.skipHooks), ...args], {
      cwd: options.cwd,
      env: gitEnvironment(options.env),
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

export const git = async (args: readonly string[], options: GitOptions): Promise<string> =>
  (await runGit(args, options)).stdout.toString("utf8").trim();

export function subagentWorktreeRoot(): string {
  return join(getDataDir(), "worktrees");
}

export async function gitToplevel(cwd: string, signal?: AbortSignal): Promise<string | undefined> {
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

export async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

async function unignoredPaths(top: string, excludes: readonly string[], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<readonly string[]> {
  if (!excludes.length) return [];
  const normalize = (path: string): string => process.platform === "win32" ? path.toLowerCase() : path;
  const input = Buffer.from(`${excludes.join("\0")}\0`);
  const result = await runGit(["check-ignore", "-z", "--stdin"], { cwd: top, env, signal, allowCodes: [1], input });
  const ignored = new Set(result.stdout.toString("utf8").split("\0").filter(Boolean).map(normalize));
  return excludes.filter(path => !ignored.has(normalize(path)));
}

const PATHSPEC_ARGUMENT_LIMIT = 64;

function addCommand(excluded: readonly string[]): { readonly args: readonly string[]; readonly input?: Buffer } {
  const pathspecs = [".", ...excluded];
  if (excluded.length <= PATHSPEC_ARGUMENT_LIMIT) return { args: ["add", "-A", "--", ...pathspecs] };
  return { args: ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], input: Buffer.from(`${pathspecs.join("\0")}\0`) };
}

export async function snapshotTree(top: string, excludes: readonly string[], signal?: AbortSignal): Promise<string> {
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
    const excluded = (await unignoredPaths(top, excludes, env, signal)).map(path => `:(exclude,literal)${path}`);
    const { args, input } = addCommand(excluded);
    await runGit(args, { cwd: top, env, signal, input });
    return await git(["write-tree"], { cwd: top, env, signal });
  } finally {
    await rm(index, { force: true }).catch(() => undefined);
  }
}

export function dataDirExcludes(top: string): string[] {
  const dataRel = relative(top, getDataDir());
  return dataRel && !dataRel.startsWith("..") && !isAbsolute(dataRel) ? [dataRel.split(sep).join("/")] : [];
}

async function captureBase(top: string, signal: AbortSignal): Promise<string> {
  const tree = await snapshotTree(top, dataDirExcludes(top), signal);
  const head = await git(["rev-parse", "--verify", "--quiet", "HEAD"], { cwd: top, signal, allowCodes: [1] });
  return git(["commit-tree", tree, ...(head ? ["-p", head] : []), "-m", "clai subagent base"], {
    cwd: top, env: GIT_IDENTITY, signal,
  });
}

export async function mergeIntoCheckout(checkout: string, linked: readonly string[], base: string, next: string, signal?: AbortSignal): Promise<readonly string[]> {
  const tree = await snapshotTree(checkout, linked, signal);
  const commit = await git(["commit-tree", tree, "-p", base, "-m", "clai subagent checkout"], { cwd: checkout, env: GIT_IDENTITY, signal });
  await git(["reset", "--quiet", commit], { cwd: checkout, signal });
  await runGit(["merge", "--no-commit", "--no-ff", "--quiet", next], { cwd: checkout, env: GIT_IDENTITY, signal, allowCodes: [1], skipHooks: true });
  const unmerged = await runGit(["diff", "--name-only", "--diff-filter=U", "-z"], { cwd: checkout, signal });
  return unmerged.stdout.toString("utf8").split("\0").filter(Boolean);
}

interface PendingBase {
  readonly controller: AbortController;
  readonly promise: Promise<string>;
  consumers: number;
}

const preparing = new Map<string, PendingBase>();

function startCapture(top: string): PendingBase {
  const controller = new AbortController();
  const promise = captureBase(top, controller.signal).finally(() => {
    if (preparing.get(top)?.controller === controller) preparing.delete(top);
  });
  const capture = { controller, promise, consumers: 0 };
  preparing.set(top, capture);
  return capture;
}

export async function sharedWorkspaceBase(top: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const capture = preparing.get(top) ?? startCapture(top);
  capture.consumers++;
  if (!signal) return capture.promise;
  return new Promise<string>((resolveBase, reject) => {
    const cancel = () => {
      reject(signal.reason);
      if (--capture.consumers) return;
      if (preparing.get(top) === capture) preparing.delete(top);
      capture.controller.abort();
    };
    signal.addEventListener("abort", cancel, { once: true });
    void capture.promise.then(resolveBase, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}

export function patchPreview(cwd: string, range: readonly string[], limit: number, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const executable = gitExecutable();
  if (!executable) return Promise.reject(gitMissing("git diff-tree preview"));
  return new Promise((resolvePreview, reject) => {
    const child = spawn(executable, [...PLATFORM_ARGS, "diff-tree", "-r", "-p", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", ...range], {
      cwd, windowsHide: true, stdio: ["ignore", "pipe", "ignore"], ...(signal ? { signal } : {}),
      env: gitEnvironment(),
    });
    let preview = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text: string) => {
      if (preview.length > limit) return;
      preview += text.slice(0, limit + 1 - preview.length);
      if (preview.length > limit) child.kill();
    });
    child.stdout.on("error", reject);
    child.on("error", reject);
    child.on("close", code => {
      if (signal?.aborted) reject(signal.reason);
      else if (code === 0 || preview.length > limit) resolvePreview(preview);
      else reject(new Error(`git diff-tree preview failed (exit ${code})`));
    });
  });
}

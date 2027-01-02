import { lstat, mkdir, readdir, readFile, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { processIdentityTracker } from "../../os/process-identity.js";
import type { SubagentIntegration, SubagentWorkspace } from "./types.js";
import { exists, git, runGit, snapshotTree, subagentWorktreeRoot } from "./workspace-git.js";

interface CheckoutLease {
  readonly pid: number;
  readonly identity?: string;
  readonly session: string;
  readonly createdAt: number;
}

const STALE_WORKTREE_MS = 7 * 24 * 60 * 60 * 1000;
const STALE_INDEX_MS = 24 * 60 * 60 * 1000;
const LEASE_SUFFIX = ".lease.json";
const PATCHED_STATUSES: ReadonlySet<SubagentIntegration["status"]> = new Set(["held", "conflict", "failed"]);

const leasePath = (checkout: string): string => `${checkout}${LEASE_SUFFIX}`;

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error ? String(error.code) : undefined;
}

function linkRemovalStopped(path: string): Error {
  return new Error(`Cleanup stopped: could not remove link ${path}; the checkout was kept.`);
}

async function removeLink(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    const code = errorCode(error);
    if (code !== "EPERM" && code !== "EISDIR") throw linkRemovalStopped(path);
    await rmdir(path).catch(() => {
      throw linkRemovalStopped(path);
    });
  }
}

async function directoryEntries(directory: string) {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw new Error(`Cleanup stopped: could not read ${directory}; the checkout was kept.`);
  }
}

async function removeLinks(directory: string): Promise<void> {
  for (const entry of await directoryEntries(directory)) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) await removeLink(path);
    else if (entry.isDirectory()) await removeLinks(path);
  }
}

export async function removeCheckout(checkout: string): Promise<void> {
  const top = await lstat(checkout).catch(() => undefined);
  if (top?.isDirectory()) await removeLinks(checkout);
  await rm(checkout, { recursive: true, force: true });
  await rm(leasePath(checkout), { force: true });
}

export async function removeSubagentWorkspace(workspace: SubagentWorkspace): Promise<void> {
  if (workspace.isolation !== "worktree") return;
  await removeCheckout(workspace.checkout);
  await git(["worktree", "prune"], { cwd: workspace.source }).catch(() => undefined);
}

export async function writeCheckoutLease(workspace: SubagentWorkspace, session: string): Promise<void> {
  if (workspace.isolation !== "worktree" || !(await exists(workspace.checkout))) return;
  const identity = await processIdentityTracker.captureAsync(process.pid);
  const lease: CheckoutLease = { pid: process.pid, ...(identity ? { identity } : {}), session, createdAt: Date.now() };
  await writeFile(leasePath(workspace.checkout), JSON.stringify(lease), { mode: 0o600 });
}

function validLease(value: unknown): value is CheckoutLease {
  if (!value || typeof value !== "object") return false;
  const lease = value as CheckoutLease;
  return Number.isSafeInteger(lease.pid) && lease.pid > 0 && (lease.identity === undefined || typeof lease.identity === "string");
}

async function leaseHeld(checkout: string): Promise<boolean> {
  const lease: unknown = await readFile(leasePath(checkout), "utf8").then(JSON.parse).catch(() => undefined);
  if (!validLease(lease)) return false;
  const owner = await processIdentityTracker.compareAsync(lease.pid, lease.identity);
  return owner === "match" || owner === "unknown";
}

async function lastActivity(checkout: string): Promise<number> {
  const [directory, lease] = await Promise.all([lstat(checkout), stat(leasePath(checkout)).catch(() => undefined)]);
  return Math.max(directory.mtimeMs, lease?.mtimeMs ?? 0);
}

async function commonGitDir(checkout: string): Promise<string | undefined> {
  try {
    const pointer = /^gitdir:\s*(.+)$/m.exec(await readFile(join(checkout, ".git"), "utf8"))?.[1]?.trim();
    return pointer ? dirname(dirname(resolve(checkout, pointer))) : undefined;
  } catch {
    return undefined;
  }
}

async function sweepCheckout(checkout: string, now: number): Promise<void> {
  if (await leaseHeld(checkout) || now - (await lastActivity(checkout)) < STALE_WORKTREE_MS) return;
  const common = await commonGitDir(checkout);
  await removeCheckout(checkout);
  if (common) await git(["--git-dir", common, "worktree", "prune"], { cwd: tmpdir() }).catch(() => undefined);
}

async function sweepEntry(repository: string, path: string, now: number): Promise<void> {
  if (repository === ".index") {
    if (now - (await lstat(path)).mtimeMs >= STALE_INDEX_MS) await rm(path, { recursive: true, force: true });
    return;
  }
  if (!path.endsWith(LEASE_SUFFIX)) return sweepCheckout(path, now);
  if (!(await exists(path.slice(0, -LEASE_SUFFIX.length)))) await rm(path, { force: true });
}

export async function sweepSubagentWorktrees(keep: ReadonlySet<string>, now = Date.now()): Promise<void> {
  const root = subagentWorktreeRoot();
  for (const repository of await readdir(root).catch(() => [])) {
    const directory = join(root, repository);
    for (const entry of await readdir(directory).catch(() => [])) {
      const path = join(directory, entry);
      if (!keep.has(path)) await sweepEntry(repository, path, now).catch(() => undefined);
    }
  }
}

export async function syncCheckoutPatch(workspace: SubagentWorkspace, integration: SubagentIntegration, path: string): Promise<void> {
  if (!PATCHED_STATUSES.has(integration.status)) return rm(path, { force: true });
  if (workspace.isolation !== "worktree" || !workspace.base || !(await exists(workspace.checkout))) return;
  const tree = await snapshotTree(workspace.checkout, workspace.linked ?? []);
  const diff = await runGit(["diff-tree", "-r", "-p", "--binary", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", workspace.base, tree], {
    cwd: workspace.checkout,
  });
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, diff.stdout, { mode: 0o600 });
}

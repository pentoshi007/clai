import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { exists, git, gitToplevel, mergeIntoCheckout, patchPreview, runGit, sharedWorkspaceBase, snapshotTree, subagentWorktreeRoot } from "./workspace-git.js";
import { linkDependencies } from "./workspace-links.js";
import { gitExecutable } from "../../os/git-executable.js";
import { removeCheckout, removeSubagentWorkspace, writeCheckoutLease } from "./checkout-lifecycle.js";
import { writeFileAtomic } from "../../tools/fs.js";
export { removeSubagentWorkspace, subagentWorktreeRoot };
export { sweepSubagentWorktrees, syncCheckoutPatch, writeCheckoutLease } from "./checkout-lifecycle.js";
import { scopeContains, scopeContainsEntry } from "./scope.js";
import { checkWorkspaceTarget } from "./write-boundary.js";
import type { SubagentFileChange, SubagentIntegration, SubagentWorkspace } from "./types.js";

export { LINKED_DIRECTORIES } from "./workspace-links.js";
const PATCH_LIMIT = 16_000;

async function sourceRoot(root: string, cwd: string, rel: string): Promise<string> {
  if (process.platform !== "win32" || !/~\d/.test(cwd)) return root;
  const alias = rel ? resolve(cwd, ...rel.split(sep).map(() => "..")) : cwd;
  return (await realpath(alias)) === root ? alias : root;
}

export const WORKTREE_NEEDS_GIT = 'isolation "worktree" needs git, which is not installed; use "shared".';
export const WORKTREE_NEEDS_REPOSITORY = 'isolation "worktree" needs a git repository; use "shared".';
const WORKTREE_WITHOUT_SUBMODULES = 'isolation "worktree" does not support submodules yet; use "shared".';

export type PreparedWorkspace = SubagentWorkspace & { readonly dropped?: readonly string[] | undefined };

export async function prepareSubagentWorkspace(input: {
  readonly id: string;
  readonly cwd: string;
  readonly session: string;
  readonly isolation: "shared" | "worktree";
  readonly signal?: AbortSignal | undefined;
}): Promise<PreparedWorkspace> {
  const worktree = input.isolation === "worktree";
  if (worktree && !gitExecutable()) throw new Error(WORKTREE_NEEDS_GIT);
  const canonical = await realpath(input.cwd);
  const root = await gitToplevel(canonical, input.signal);
  const cwd = process.platform === "win32" && /~\d/.test(input.cwd) ? resolve(input.cwd) : canonical;
  if (!root && worktree) throw new Error(WORKTREE_NEEDS_REPOSITORY);
  if (!root) return Object.freeze({ isolation: "shared", source: cwd, checkout: cwd, cwd });
  const rel = relative(root, canonical);
  const top = await sourceRoot(root, cwd, rel);
  if (!worktree) return Object.freeze({ isolation: "shared", source: top, checkout: top, cwd });
  const base = await sharedWorkspaceBase(root, input.signal);
  if (await git(["ls-tree", "--name-only", base, "--", ".gitmodules"], { cwd: root, signal: input.signal })) throw new Error(WORKTREE_WITHOUT_SUBMODULES);
  return createWorktree(input, base, top, rel);
}

async function createWorktree(input: { readonly id: string; readonly session: string; readonly signal?: AbortSignal | undefined }, base: string, top: string, rel: string): Promise<PreparedWorkspace> {
  input.signal?.throwIfAborted();
  const checkout = join(subagentWorktreeRoot(), createHash("sha256").update(top).digest("hex").slice(0, 12), input.id.replace(/-/g, "").slice(0, 12));
  await removeCheckout(checkout);
  await mkdir(dirname(checkout), { recursive: true });
  try {
    await git(["worktree", "add", "--force", "--detach", "--quiet", checkout, base], { cwd: top, signal: input.signal, skipHooks: true });
    const { linked, dropped } = await linkDependencies(top, checkout, input.signal);
    input.signal?.throwIfAborted();
    const workspace: SubagentWorkspace = Object.freeze({
      isolation: "worktree", source: top, checkout, base,
      cwd: rel ? join(checkout, rel) : checkout,
      linked: Object.freeze(linked),
    });
    await writeCheckoutLease(workspace, input.session);
    return dropped.length ? { ...workspace, dropped: Object.freeze(dropped) } : workspace;
  } catch (error) {
    await removeSubagentWorkspace({ isolation: "worktree", source: top, checkout, cwd: checkout, base, linked: [] }).catch(() => undefined);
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

export interface RawChange {
  readonly path: string;
  readonly oldMode: string;
  readonly newMode: string;
  readonly oldSha: string;
  readonly newSha: string;
  readonly status: string;
}

export function parseRaw(output: Buffer): RawChange[] {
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
  if (!raw.length) return { tree, raw, files: [], patch: "", patchTruncated: false };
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
  const fullPatch = await patchPreview(workspace.checkout, range, PATCH_LIMIT, signal);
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

export const isText = (value: Uint8Array): boolean => !value.subarray(0, 8192).includes(0);

export async function mergeText(ours: Uint8Array, base: Uint8Array, theirs: Uint8Array, label: string, signal?: AbortSignal): Promise<{ text: Buffer; conflicts: number }> {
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

async function writeContent(path: string, content: Buffer, symlinked: boolean): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const info = await lstat(path).catch(() => undefined);
  if (info && (info.isSymbolicLink() || symlinked)) await unlink(path);
  if (symlinked && await symlink(content.toString("utf8"), path).then(() => true, () => false)) return;
  await writeFileAtomic(path, content);
}

async function applyWrite(plan: PlannedWrite): Promise<void> {
  if (plan.content === null) return rm(plan.path, { force: true });
  if (plan.content !== undefined) await writeContent(plan.path, plan.content, plan.symlink);
  if (plan.executable === undefined || process.platform === "win32") return;
  const mode = (await stat(plan.path)).mode;
  await chmod(plan.path, plan.executable ? mode | 0o111 : mode & ~0o111);
}

interface IntegrateOptions {
  readonly label: string;
  readonly scope?: readonly string[] | undefined;
  readonly force?: boolean | undefined;
  readonly markers?: boolean | undefined;
  readonly hold?: boolean | undefined;
  readonly pending?: readonly string[] | undefined;
  readonly patch?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

type IntegrationSummary = Pick<SubagentIntegration, "files" | "patch" | "patchTruncated">;

interface ChangeFacts {
  readonly change: RawChange;
  readonly target: string;
  readonly base: string | undefined;
  readonly child: string | undefined;
  readonly symlink: boolean;
  readonly executable: boolean | undefined;
}

type ChangePlan =
  | { readonly kind: "write"; readonly write: PlannedWrite; readonly markers: boolean }
  | { readonly kind: "unchanged" }
  | { readonly kind: "conflict" }
  | { readonly kind: "submodule" };

interface MergePlan {
  readonly writes: PlannedWrite[];
  readonly conflicts: string[];
  readonly markers: string[];
  readonly unresolved: string[];
  readonly skipped: string[];
}

const MAX_LISTED_STRAYS = 20;

function changeSummary(captured: CapturedChanges): IntegrationSummary {
  return { files: Object.freeze(captured.files), patch: captured.patch || undefined, patchTruncated: captured.patchTruncated || undefined };
}

const linkChange = (change: RawChange): boolean => change.newMode === "120000" || change.oldMode === "120000";

const changeInScope = (scope: readonly string[], source: string, change: RawChange): boolean =>
  (linkChange(change) ? scopeContainsEntry : scopeContains)(scope, join(source, change.path));

function partitionByScope(raw: readonly RawChange[], scope: readonly string[] | undefined, source: string): { readonly inside: RawChange[]; readonly strays: RawChange[] } {
  const inside: RawChange[] = [];
  const strays: RawChange[] = [];
  for (const change of raw) (scope && !changeInScope(scope, source, change) ? strays : inside).push(change);
  return { inside, strays };
}

function strayField(strays: readonly RawChange[]): Pick<SubagentIntegration, "strays"> {
  return strays.length ? { strays: Object.freeze(strays.map((change) => change.path)) } : {};
}

function heldStrays(summary: IntegrationSummary, merged: number, strays: readonly RawChange[]): SubagentIntegration {
  const listed = strays.slice(0, MAX_LISTED_STRAYS).map((change) => change.path).join(", ");
  const more = strays.length > MAX_LISTED_STRAYS ? ` and ${strays.length - MAX_LISTED_STRAYS} more` : "";
  return Object.freeze({
    status: "held", ...summary, ...strayField(strays),
    detail: `Merged ${merged} files in scope. Held ${strays.length} outside scope: ${listed}${more}. Apply to include them or discard to drop them.`,
  });
}

function changeFacts(workspace: SubagentWorkspace, change: RawChange): ChangeFacts {
  const symlink = linkChange(change);
  const modeKept = change.status === "D" || symlink || change.oldMode === change.newMode;
  return {
    change, target: join(workspace.source, change.path), symlink,
    base: change.status === "A" ? undefined : change.oldSha,
    child: change.status === "D" ? undefined : change.newSha,
    executable: modeKept ? undefined : change.newMode === "100755",
  };
}

async function plannedWrite(workspace: SubagentWorkspace, facts: ChangeFacts, sha: string | undefined, signal?: AbortSignal): Promise<PlannedWrite> {
  const link = facts.change.newMode === "120000";
  const content = sha === undefined ? null : link ? await blob(workspace, sha, signal) : await smudged(workspace, facts.change.path, sha, signal);
  return { path: facts.target, symlink: link, executable: facts.executable, content };
}

function modeOnly(facts: ChangeFacts): ChangePlan {
  if (facts.executable === undefined || facts.child === undefined) return { kind: "unchanged" };
  return { kind: "write", write: { path: facts.target, symlink: false, executable: facts.executable }, markers: false };
}

async function textInputs(workspace: SubagentWorkspace, facts: ChangeFacts, ours: MainState, signal?: AbortSignal) {
  const oursSha = ours.kind === "entry" && !ours.link ? ours.sha : undefined;
  if (facts.symlink || !oursSha || !facts.base || !facts.child) return undefined;
  const [mine, base, theirs] = await Promise.all([blob(workspace, oursSha, signal), blob(workspace, facts.base, signal), blob(workspace, facts.child, signal)]);
  return isText(mine) && isText(base) && isText(theirs) ? { mine, base, theirs } : undefined;
}

async function mergeChange(workspace: SubagentWorkspace, facts: ChangeFacts, ours: MainState, options: IntegrateOptions): Promise<ChangePlan> {
  const inputs = await textInputs(workspace, facts, ours, options.signal);
  if (!inputs) return { kind: "conflict" };
  const merged = await mergeText(inputs.mine, inputs.base, inputs.theirs, options.label, options.signal);
  if (merged.conflicts && !options.markers) return { kind: "conflict" };
  const write = await plannedWrite(workspace, facts, await storeBlob(workspace, merged.text, options.signal), options.signal);
  return { kind: "write", write, markers: merged.conflicts > 0 };
}

async function planChange(workspace: SubagentWorkspace, change: RawChange, options: IntegrateOptions): Promise<ChangePlan> {
  if (change.oldMode === "160000" || change.newMode === "160000") return { kind: "submodule" };
  const facts = changeFacts(workspace, change);
  await checkWorkspaceTarget(workspace.source, facts.target, true);
  const ours = await mainState(workspace, change.path, options.signal);
  if (ours.kind === "directory") return { kind: "conflict" };
  const oursSha = ours.kind === "missing" ? undefined : ours.sha;
  if (oursSha === facts.child) return modeOnly(facts);
  if (oursSha === facts.base) return { kind: "write", write: await plannedWrite(workspace, facts, facts.child, options.signal), markers: false };
  return mergeChange(workspace, facts, ours, options);
}

function recordPlan(merge: MergePlan, path: string, planned: ChangePlan): void {
  if (planned.kind === "submodule") merge.skipped.push(path);
  if (planned.kind === "conflict") {
    merge.conflicts.push(path);
    merge.unresolved.push(path);
  }
  if (planned.kind !== "write") return;
  merge.writes.push(planned.write);
  if (!planned.markers) return;
  merge.conflicts.push(path);
  merge.markers.push(path);
}

async function planChanges(workspace: SubagentWorkspace, changes: readonly RawChange[], options: IntegrateOptions): Promise<MergePlan> {
  const merge: MergePlan = { writes: [], conflicts: [], markers: [], unresolved: [], skipped: [] };
  for (const change of changes) {
    options.signal?.throwIfAborted();
    recordPlan(merge, change.path, await planChange(workspace, change, options));
  }
  return merge;
}

function conflictDetail(merge: MergePlan, options: IntegrateOptions): string | undefined {
  if (merge.skipped.length) return `Submodule pointer changes require manual review: ${merge.skipped.join(", ")}`;
  if (!options.force) return undefined;
  return options.markers
    ? "Binary or structural conflicts require manual resolution. No changes were applied."
    : "No changes were applied. Rebase to resolve the conflicts in the checkout, or apply with markers to write conflict markers into the project.";
}

function conflictResult(summary: IntegrationSummary, merge: MergePlan, options: IntegrateOptions): SubagentIntegration {
  const detail = conflictDetail(merge, options);
  const pending = options.pending ? { strays: Object.freeze([...options.pending]) } : {};
  return Object.freeze({ status: "conflict", ...summary, ...pending, conflicts: Object.freeze([...merge.conflicts, ...merge.skipped]), detail });
}

function pendingChanges(raw: readonly RawChange[], pending: readonly string[] | undefined): readonly RawChange[] {
  if (!pending) return raw;
  const waiting = new Set(pending);
  return raw.filter((change) => waiting.has(change.path));
}

function appliedResult(summary: IntegrationSummary, merge: MergePlan): SubagentIntegration {
  return Object.freeze({
    status: "applied", ...summary,
    ...(merge.conflicts.length ? { conflicts: Object.freeze(merge.conflicts) } : {}),
    ...(merge.markers.length ? { markers: Object.freeze(merge.markers) } : {}),
  });
}

async function applyPlans(workspace: SubagentWorkspace, writes: readonly PlannedWrite[]): Promise<void> {
  for (const write of writes) {
    await checkWorkspaceTarget(workspace.source, write.path, write.content !== undefined);
    await applyWrite(write);
  }
}

async function missingCheckout(source: string, patch: string | undefined): Promise<SubagentIntegration> {
  const saved = patch !== undefined && await exists(patch);
  const detail = saved
    ? `The isolated checkout no longer exists. Its changes are saved in ${patch}; apply them with git -C "${source}" apply --3way "${patch}".`
    : "The isolated checkout no longer exists; its changes cannot be integrated.";
  return Object.freeze({ status: "failed", files: Object.freeze([]), detail });
}

const CONFLICT_MARKER = /^<{7}(?: |$)/m;

async function unresolvedRebaseConflicts(workspace: SubagentWorkspace, signal?: AbortSignal): Promise<readonly string[]> {
  const unmerged = await runGit(["diff", "--name-only", "--diff-filter=U", "-z"], { cwd: workspace.checkout, signal }).catch(() => undefined);
  const paths = unmerged ? unmerged.stdout.toString("utf8").split("\0").filter(Boolean) : [];
  const remaining: string[] = [];
  for (const path of paths) {
    const text = await readFile(join(workspace.checkout, path), "utf8").catch(() => undefined);
    if (text === undefined || CONFLICT_MARKER.test(text)) remaining.push(path);
  }
  return remaining;
}

function missingPendingPaths(raw: readonly RawChange[], pending: readonly string[] | undefined): readonly string[] {
  if (!pending?.length) return [];
  const present = new Set(raw.map((change) => change.path));
  return pending.filter((path) => !present.has(path));
}

function heldConflict(summary: IntegrationSummary, conflicts: readonly string[], strays: readonly string[], detail: string): SubagentIntegration {
  return Object.freeze({ status: "conflict", ...summary, strays: Object.freeze([...strays]), conflicts: Object.freeze([...conflicts]), detail });
}

async function applyPendingChanges(
  workspace: SubagentWorkspace,
  captured: CapturedChanges,
  summary: IntegrationSummary,
  options: IntegrateOptions,
): Promise<SubagentIntegration> {
  const missing = missingPendingPaths(captured.raw, options.pending);
  if (missing.length) return heldConflict(summary, missing, options.pending!, `Held files were renamed or removed in the checkout and need manual review: ${missing.join(", ")}.`);
  const { inside, strays } = partitionByScope(pendingChanges(captured.raw, options.pending), options.force ? undefined : options.scope, workspace.source);
  const merge = await planChanges(workspace, inside, options);
  if (merge.unresolved.length || merge.skipped.length) return conflictResult(summary, merge, options);
  await applyPlans(workspace, merge.writes);
  return strays.length ? heldStrays(summary, inside.length, strays) : appliedResult(summary, merge);
}

export async function integrateSubagentWorkspace(workspace: SubagentWorkspace, options: IntegrateOptions): Promise<SubagentIntegration> {
  if (workspace.isolation === "shared") return Object.freeze({ status: "direct", files: Object.freeze([]) });
  if (!(await exists(workspace.checkout))) return missingCheckout(workspace.source, options.patch);
  const unresolved = await unresolvedRebaseConflicts(workspace, options.signal);
  const captured = await captureChanges(workspace, options.signal);
  const summary = changeSummary(captured);
  if (unresolved.length) return heldConflict(summary, unresolved, options.pending ?? [], `Unresolved rebase conflicts remain in the checkout: ${unresolved.join(", ")}.`);
  if (!captured.raw.length) return Object.freeze({ status: "none", ...summary });
  if (options.hold) return Object.freeze({ status: "held", ...summary });
  return applyPendingChanges(workspace, captured, summary, options);
}

export async function rebaseSubagentWorkspace(workspace: SubagentWorkspace, signal?: AbortSignal): Promise<{ readonly workspace: SubagentWorkspace; readonly conflicts: readonly string[] }> {
  if (workspace.isolation !== "worktree" || !workspace.base) throw new Error("Rebase applies only to worktree children.");
  if (!(await exists(workspace.checkout))) throw new Error("The isolated checkout no longer exists, so there is nothing to rebase.");
  const next = await sharedWorkspaceBase(workspace.source, signal);
  const conflicts = await mergeIntoCheckout(workspace.checkout, workspace.linked ?? [], workspace.base, next, signal);
  return { workspace: Object.freeze({ ...workspace, base: next }), conflicts: Object.freeze(conflicts) };
}

export function discardedFiles(integration: SubagentIntegration | undefined): readonly SubagentFileChange[] {
  const strays = new Set(integration?.strays ?? []);
  const files = integration?.files ?? [];
  return strays.size ? Object.freeze(files.filter((file) => strays.has(file.path))) : files;
}

export function mergedFiles(integration: SubagentIntegration): readonly SubagentFileChange[] {
  if (integration.status === "applied") return integration.files;
  const strays = new Set(integration.strays ?? []);
  return integration.status === "held" && strays.size ? Object.freeze(integration.files.filter((file) => !strays.has(file.path))) : [];
}

export async function workspaceAvailable(workspace: SubagentWorkspace): Promise<boolean> {
  return workspace.isolation === "shared" ? exists(workspace.cwd) : exists(workspace.checkout);
}

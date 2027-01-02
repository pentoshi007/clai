import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  integrateSubagentWorkspace,
  prepareSubagentWorkspace,
  rebaseSubagentWorkspace,
  removeSubagentWorkspace,
  rewriteWorkspaceCommand,
  discardedFiles,
  mergedFiles,
  sourcePath,
  sweepSubagentWorktrees,
  syncCheckoutPatch,
  workspacePath,
  type PreparedWorkspace,
} from "../../src/agent/subagents/workspace.js";
import type { SubagentWorkspace } from "../../src/agent/subagents/types.js";
import { sharedWorkspaceBase } from "../../src/agent/subagents/workspace-git.js";
import { linkDependencies } from "../../src/agent/subagents/workspace-links.js";

vi.mock("node:fs/promises", async (load) => {
  const actual = await load<typeof import("node:fs/promises")>();
  return { ...actual, unlink: vi.fn(actual.unlink) };
});

const hasGit = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const linkType = process.platform === "win32" ? "junction" : "dir";
const UNASSIGNED_PID = 2 ** 31 - 1;
const EIGHT_DAYS_MS = 8 * 24 * 60 * 60 * 1000;

describe.skipIf(!hasGit)("subagent git workspaces", { timeout: 30_000 }, () => {
  let root: string;
  let repo: string;
  let previousDataDir: string | undefined;
  const created: SubagentWorkspace[] = [];

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "clai-workspace-")));
    repo = join(root, "repo");
    mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
    previousDataDir = process.env.CLAI_DATA_DIR;
    process.env.CLAI_DATA_DIR = join(root, "data");
    git(root, "init", "-q", repo);
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "core.autocrlf", "false");
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
    writeFileSync(join(repo, "a.txt"), "one\ntwo\nthree\nfour\nfive\n");
    writeFileSync(join(repo, "b.txt"), "committed\n");
    writeFileSync(join(repo, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");
    writeFileSync(join(repo, "b.txt"), "uncommitted\n");
    writeFileSync(join(repo, "c.txt"), "untracked\n");
    git(repo, "add", "b.txt");
  });

  afterEach(async () => {
    for (const workspace of created.splice(0)) await removeSubagentWorkspace(workspace);
    if (previousDataDir === undefined) delete process.env.CLAI_DATA_DIR;
    else process.env.CLAI_DATA_DIR = previousDataDir;
    rmSync(root, { recursive: true, force: true });
  });

  const prepare = async (id: string): Promise<SubagentWorkspace> => {
    const workspace = await prepareSubagentWorkspace({ id, cwd: repo, session: "parent", isolation: "worktree" });
    created.push(workspace);
    return workspace;
  };

  it("recreates a child checkout whose directory disappeared", async () => {
    const first = await prepare("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    rmSync(first.checkout, { recursive: true, force: true });
    const again = await prepare("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    expect(again.checkout).toBe(first.checkout);
    expect(readFileSync(join(again.checkout, "c.txt"), "utf8")).toBe("untracked\n");
  });

  it("shares only in-flight snapshots and isolates cancellation between simultaneous consumers", async () => {
    const controller = new AbortController();
    const cancelled = sharedWorkspaceBase(repo, controller.signal);
    const first = sharedWorkspaceBase(repo);
    const sibling = sharedWorkspaceBase(repo);
    controller.abort();
    const order: string[] = [];
    const live = first.then(base => { order.push("live"); return base; });
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    order.push("cancelled");
    const [base, same] = await Promise.all([live, sibling]);
    expect(order).toEqual(["cancelled", "live"]);
    expect(same).toBe(base);
    expect(git(repo, "show", `${base}:b.txt`)).toBe("uncommitted");
    writeFileSync(join(repo, "b.txt"), "updated\n");
    const next = await sharedWorkspaceBase(repo);
    expect(git(repo, "show", `${next}:b.txt`)).toBe("updated");
  });

  it("bounds a large patch preview, merges in-scope changes and holds strays until apply", async () => {
    const workspace = await prepare("scope");
    writeFileSync(join(workspace.checkout, "a.txt"), "large\n".repeat(65_536));
    writeFileSync(join(workspace.checkout, "b.txt"), "outside\n");
    const scope = [join(repo, "a.txt")];
    const held = await integrateSubagentWorkspace(workspace, { label: "worker", scope });
    expect(held).toMatchObject({ status: "held", patchTruncated: true, strays: ["b.txt"] });
    expect(mergedFiles(held).map(({ path }) => path)).toEqual(["a.txt"]);
    expect(discardedFiles(held).map(({ path }) => path)).toEqual(["b.txt"]);
    expect(held.patch?.length).toBeLessThanOrEqual(16_000);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("large\n".repeat(65_536));
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("uncommitted\n");
    const applied = await integrateSubagentWorkspace(workspace, { label: "worker", scope, force: true });
    expect(applied.status).toBe("applied");
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("outside\n");
  });

  it.runIf(process.platform !== "win32")("merges the deletion of an in-scope link to an outside file and keeps the target", async () => {
    writeFileSync(join(root, "outside.txt"), "keep\n");
    symlinkSync("../outside.txt", join(repo, "link.txt"));
    git(repo, "add", "link.txt");
    git(repo, "commit", "-q", "-m", "link", "--", "link.txt");
    const workspace = await prepare("link-delete");
    await unlink(join(workspace.checkout, "link.txt"));
    const result = await integrateSubagentWorkspace(workspace, { label: "subagent:link", scope: [repo] });
    expect(result).toMatchObject({ status: "applied" });
    expect(result.files.map((file) => `${file.change}:${file.path}`)).toEqual(["deleted:link.txt"]);
    expect(existsSync(join(repo, "link.txt"))).toBe(false);
    expect(readFileSync(join(root, "outside.txt"), "utf8")).toBe("keep\n");
  });

  it("merges the in-scope file of a run that also produced a stray, then applies the stray", async () => {
    const workspace = await prepare("strays-1");
    mkdirSync(join(workspace.checkout, "src", "a"), { recursive: true });
    mkdirSync(join(workspace.checkout, "src", "b"), { recursive: true });
    writeFileSync(join(workspace.checkout, "src", "a", "one.ts"), "export const one = 1;\n");
    writeFileSync(join(workspace.checkout, "src", "b", "two.ts.snap"), "snapshot\n");
    const scope = [join(repo, "src", "a")];
    const held = await integrateSubagentWorkspace(workspace, { label: "subagent:strays", scope });
    expect(held).toMatchObject({
      status: "held", strays: ["src/b/two.ts.snap"],
      detail: "Merged 1 files in scope. Held 1 outside scope: src/b/two.ts.snap. Apply to include them or discard to drop them.",
    });
    expect(readFileSync(join(repo, "src", "a", "one.ts"), "utf8")).toBe("export const one = 1;\n");
    expect(existsSync(join(repo, "src", "b", "two.ts.snap"))).toBe(false);
    const applied = await integrateSubagentWorkspace(workspace, { label: "subagent:strays", scope, force: true });
    expect(applied.status).toBe("applied");
    expect(applied.files.map((file) => file.path).sort()).toEqual(["src/a/one.ts", "src/b/two.ts.snap"]);
    expect(readFileSync(join(repo, "src", "b", "two.ts.snap"), "utf8")).toBe("snapshot\n");
    expect(readFileSync(join(repo, "src", "a", "one.ts"), "utf8")).toBe("export const one = 1;\n");
  });

  it("applies only the held strays after the parent edits a file the partial merge already added", async () => {
    const workspace = await prepare("strays-2");
    mkdirSync(join(workspace.checkout, "src", "a"), { recursive: true });
    writeFileSync(join(workspace.checkout, "src", "a", "one.ts"), "export const one = 1;\n");
    writeFileSync(join(workspace.checkout, "notes.md"), "stray\n");
    const scope = [join(repo, "src", "a")];
    const held = await integrateSubagentWorkspace(workspace, { label: "subagent:strays", scope });
    expect(held).toMatchObject({ status: "held", strays: ["notes.md"] });
    writeFileSync(join(repo, "src", "a", "one.ts"), "export const one = 2;\n");
    const applied = await integrateSubagentWorkspace(workspace, { label: "subagent:strays", scope, force: true, pending: held.strays });
    expect(applied.status).toBe("applied");
    expect(readFileSync(join(repo, "notes.md"), "utf8")).toBe("stray\n");
    expect(readFileSync(join(repo, "src", "a", "one.ts"), "utf8")).toBe("export const one = 2;\n");
  });

  it("writes nothing when an in-scope change conflicts next to a stray", async () => {
    const workspace = await prepare("strays-2");
    writeFileSync(join(workspace.checkout, "a.txt"), "one\nchild\nthree\nfour\nfive\n");
    writeFileSync(join(workspace.checkout, "e.txt"), "stray\n");
    writeFileSync(join(repo, "a.txt"), "one\nmain\nthree\nfour\nfive\n");
    const result = await integrateSubagentWorkspace(workspace, { label: "subagent:test", scope: [join(repo, "a.txt")] });
    expect(result).toMatchObject({ status: "conflict", conflicts: ["a.txt"] });
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("one\nmain\nthree\nfour\nfive\n");
    expect(existsSync(join(repo, "e.txt"))).toBe(false);
  });

  it("merges nothing for an unfinished attempt and keeps every change held", async () => {
    const workspace = await prepare("strays-3");
    writeFileSync(join(workspace.checkout, "a.txt"), "ONE\ntwo\nthree\nfour\nfive\n");
    writeFileSync(join(workspace.checkout, "e.txt"), "stray\n");
    const result = await integrateSubagentWorkspace(workspace, { label: "x", scope: [join(repo, "a.txt")], hold: true });
    expect(result).toMatchObject({ status: "held" });
    expect(result.strays).toBeUndefined();
    expect(result.detail).toBeUndefined();
    expect(discardedFiles(result).map(({ path }) => path)).toEqual(["a.txt", "e.txt"]);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("one\ntwo\nthree\nfour\nfive\n");
  });

  it("snapshots the working tree, links dependencies, and leaves the user's index untouched", async () => {
    const stagedBefore = git(repo, "diff", "--cached", "--name-only");
    const workspace = await prepare("snapshot-1");
    expect(workspace.isolation).toBe("worktree");
    expect(workspace.checkout.startsWith(join(root, "data"))).toBe(true);
    expect(readFileSync(join(workspace.checkout, "b.txt"), "utf8")).toBe("uncommitted\n");
    expect(readFileSync(join(workspace.checkout, "c.txt"), "utf8")).toBe("untracked\n");
    expect(lstatSync(join(workspace.checkout, "node_modules")).isSymbolicLink()).toBe(true);
    expect(workspace.linked).toEqual(["node_modules"]);
    expect(git(repo, "diff", "--cached", "--name-only")).toBe(stagedBefore);
    expect(git(repo, "status", "--porcelain")).toContain("?? c.txt");
  });

  it("maps main-tree paths and commands into the checkout", async () => {
    const workspace = await prepare("mapping-1");
    expect(workspacePath(workspace, join(repo, "src/x.ts"))).toBe(join(workspace.checkout, "src/x.ts"));
    expect(workspacePath(workspace, "src/x.ts")).toBe(join(workspace.checkout, "src/x.ts"));
    expect(sourcePath(workspace, join(workspace.checkout, "a.txt"))).toBe(join(repo, "a.txt"));
    expect(sourcePath(workspace, join(root, "elsewhere"))).toBeUndefined();
    expect(rewriteWorkspaceCommand(workspace, `cd ${repo} && cat "${repo}/a.txt" ${repo}-other`))
      .toBe(`cd ${workspace.checkout} && cat "${workspace.checkout}/a.txt" ${repo}-other`);
  });

  it("merges non-overlapping edits, additions and deletions into the main tree", async () => {
    const workspace = await prepare("merge-1");
    writeFileSync(join(workspace.checkout, "a.txt"), "ONE\ntwo\nthree\nfour\nfive\n");
    writeFileSync(join(workspace.checkout, "d.txt"), "added by child\n");
    rmSync(join(workspace.checkout, "c.txt"));
    writeFileSync(join(repo, "a.txt"), "one\ntwo\nthree\nfour\nFIVE\n");
    const result = await integrateSubagentWorkspace(workspace, { label: "subagent:test" });
    expect(result.status).toBe("applied");
    expect(result.files.map((file) => `${file.change}:${file.path}`).sort()).toEqual(["added:d.txt", "deleted:c.txt", "modified:a.txt"]);
    expect(result.patch).toContain("+ONE");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("ONE\ntwo\nthree\nfour\nFIVE\n");
    expect(readFileSync(join(repo, "d.txt"), "utf8")).toBe("added by child\n");
    expect(existsSync(join(repo, "c.txt"))).toBe(false);
    expect(existsSync(join(repo, "node_modules", "dep", "index.js"))).toBe(true);
  });

  it("captures a same-size edit whose Git stat matches the original index", async () => {
    const workspace = await prepare("racy-1");
    const path = join(workspace.checkout, "a.txt");
    const timestamp = new Date("2021-02-03T04:05:06Z");
    const index = git(workspace.checkout, "rev-parse", "--path-format=absolute", "--git-path", "index");
    const mainIndex = join(repo, ".git", "index");
    git(repo, "config", "core.checkStat", "minimal");
    git(repo, "config", "core.trustctime", "false");
    utimesSync(path, timestamp, timestamp);
    git(workspace.checkout, "update-index", "--refresh");
    utimesSync(index, timestamp, timestamp);
    const originalIndex = readFileSync(index);
    const originalMainIndex = readFileSync(mainIndex);
    writeFileSync(path, "ONE\ntwo\nthree\nfour\nfive\n");
    utimesSync(path, timestamp, timestamp);
    const result = await integrateSubagentWorkspace(workspace, { label: "subagent:racy" });
    expect(result).toMatchObject({ status: "applied", files: [{ path: "a.txt", change: "modified" }] });
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("ONE\ntwo\nthree\nfour\nfive\n");
    expect(readFileSync(index)).toEqual(originalIndex);
    expect(readFileSync(mainIndex)).toEqual(originalMainIndex);
  });

  it("holds conflicting edits without touching the main tree, writes nothing on apply, and writes markers only when asked", async () => {
    const workspace = await prepare("conflict-1");
    writeFileSync(join(workspace.checkout, "a.txt"), "one\nchild\nthree\nfour\nfive\n");
    writeFileSync(join(repo, "a.txt"), "one\nmain\nthree\nfour\nfive\n");
    const held = await integrateSubagentWorkspace(workspace, { label: "subagent:test" });
    expect(held.status).toBe("conflict");
    expect(held.conflicts).toEqual(["a.txt"]);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("one\nmain\nthree\nfour\nfive\n");
    const applied = await integrateSubagentWorkspace(workspace, { label: "subagent:test", force: true });
    expect(applied).toMatchObject({ status: "conflict", conflicts: ["a.txt"], detail: expect.stringContaining("Rebase to resolve the conflicts in the checkout") });
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("one\nmain\nthree\nfour\nfive\n");
    const forced = await integrateSubagentWorkspace(workspace, { label: "subagent:test", force: true, markers: true });
    expect(forced.status).toBe("applied");
    expect(forced.markers).toEqual(["a.txt"]);
    const merged = readFileSync(join(repo, "a.txt"), "utf8");
    expect(merged).toContain("<<<<<<< main");
    expect(merged).toContain(">>>>>>> subagent:test");
  });

  it("reports held or empty changes and removes the checkout and its registration", async () => {
    const workspace = await prepare("hold-1");
    expect((await integrateSubagentWorkspace(workspace, { label: "x", hold: true })).status).toBe("none");
    writeFileSync(join(workspace.checkout, "e.txt"), "pending\n");
    expect((await integrateSubagentWorkspace(workspace, { label: "x", hold: true })).status).toBe("held");
    expect(existsSync(join(repo, "e.txt"))).toBe(false);
    await removeSubagentWorkspace(workspace);
    expect(existsSync(workspace.checkout)).toBe(false);
    expect(git(repo, "worktree", "list")).not.toContain(workspace.checkout);
    expect(existsSync(join(repo, "node_modules", "dep", "index.js"))).toBe(true);
  });

  it("removes every link in a checkout, including ones a tool created, without touching their targets", async () => {
    const workspace = await prepare("links-1");
    const external = join(root, "external");
    mkdirSync(join(external, "pkg"), { recursive: true });
    writeFileSync(join(external, "pkg", "index.js"), "kept\n");
    symlinkSync(join(external, "pkg"), join(external, "alias"), linkType);
    mkdirSync(join(workspace.checkout, "packages", "app"), { recursive: true });
    symlinkSync(external, join(workspace.checkout, "packages", "app", "node_modules"), linkType);
    await removeSubagentWorkspace(workspace);
    expect(existsSync(workspace.checkout)).toBe(false);
    expect(readFileSync(join(external, "pkg", "index.js"), "utf8")).toBe("kept\n");
    expect(lstatSync(join(external, "alias")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(repo, "node_modules", "dep", "index.js"))).toBe(true);
  });

  it("keeps the checkout and names the link when a link cannot be removed", async () => {
    const workspace = await prepare("busy-link");
    vi.mocked(unlink).mockRejectedValueOnce(Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" }));
    await expect(removeSubagentWorkspace(workspace)).rejects.toThrow(
      `Cleanup stopped: could not remove link ${join(workspace.checkout, "node_modules")}; the checkout was kept.`);
    expect(existsSync(join(workspace.checkout, "a.txt"))).toBe(true);
    expect(existsSync(join(repo, "node_modules", "dep", "index.js"))).toBe(true);
  });

  it("sweeps a week-old checkout only when its lease is abandoned and keeps its saved patch", async () => {
    const live = await prepare("lease-live");
    const abandoned = await prepare("lease-gone");
    writeFileSync(join(abandoned.checkout, "held.txt"), "held\n");
    const patch = join(root, "patches", "lease-gone.patch");
    await syncCheckoutPatch(abandoned, await integrateSubagentWorkspace(abandoned, { label: "x", hold: true }), patch);
    writeFileSync(`${abandoned.checkout}.lease.json`, JSON.stringify({ pid: UNASSIGNED_PID, session: "parent", createdAt: 0 }));
    const old = new Date(Date.now() - EIGHT_DAYS_MS);
    for (const checkout of [live.checkout, abandoned.checkout]) {
      utimesSync(checkout, old, old);
      utimesSync(`${checkout}.lease.json`, old, old);
    }
    await sweepSubagentWorktrees(new Set());
    expect(existsSync(join(live.checkout, "a.txt"))).toBe(true);
    expect(existsSync(abandoned.checkout)).toBe(false);
    expect(existsSync(`${abandoned.checkout}.lease.json`)).toBe(false);
    expect(git(repo, "worktree", "list")).not.toContain(abandoned.checkout);
    expect(readFileSync(patch, "utf8")).toContain("+held");
  });

  it("names the saved patch of a vanished checkout, and the patch applies with git apply --3way", async () => {
    const workspace = await prepare("patch-1");
    const binary = Buffer.from([0, 159, 146, 150, 255]);
    writeFileSync(join(workspace.checkout, "a.txt"), "ONE\ntwo\nthree\nfour\nfive\n");
    writeFileSync(join(workspace.checkout, "image.bin"), binary);
    const patch = join(root, "patches", "patch-1.patch");
    await syncCheckoutPatch(workspace, await integrateSubagentWorkspace(workspace, { label: "x", hold: true }), patch);
    await removeSubagentWorkspace(workspace);
    writeFileSync(join(repo, "a.txt"), "one\ntwo\nthree\nFOUR\nfive\n");
    git(repo, "add", "a.txt");
    expect(await integrateSubagentWorkspace(workspace, { label: "x", patch })).toEqual({
      status: "failed", files: [],
      detail: `The isolated checkout no longer exists. Its changes are saved in ${patch}; apply them with git -C "${repo}" apply --3way "${patch}".`,
    });
    execFileSync("git", ["-C", repo, "apply", "--3way", patch], { cwd: join(repo, "node_modules") });
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("ONE\ntwo\nthree\nFOUR\nfive\n");
    expect(readFileSync(join(repo, "image.bin"))).toEqual(binary);
    await syncCheckoutPatch(workspace, { status: "discarded", files: [] }, patch);
    expect(existsSync(patch)).toBe(false);
  });

  it("captures changes when .gitignore ignores linked dependencies without a trailing slash", async () => {
    writeFileSync(join(repo, ".gitignore"), "node_modules\n");
    git(repo, "add", ".gitignore");
    git(repo, "commit", "-q", "-m", "ignore node_modules");
    const workspace = await prepare("ignore-noslash");
    writeFileSync(join(workspace.checkout, "e.txt"), "added\n");
    const result = await integrateSubagentWorkspace(workspace, { label: "worker" });
    expect(result).toMatchObject({ status: "applied", files: [{ path: "e.txt", change: "added" }] });
    expect(readFileSync(join(repo, "e.txt"), "utf8")).toBe("added\n");
    expect(existsSync(join(repo, "node_modules", "dep", "index.js"))).toBe(true);
  });

  it("works in place outside git repositories", async () => {
    const plain = join(root, "plain");
    mkdirSync(plain);
    const workspace = await prepareSubagentWorkspace({ id: "plain-1", cwd: plain, session: "parent", isolation: "shared" });
    expect(workspace).toMatchObject({ isolation: "shared", source: plain, checkout: plain, cwd: plain });
    expect((await integrateSubagentWorkspace(workspace, { label: "x" })).status).toBe("direct");
  });

  it("edits a git project in place with shared isolation and refuses a worktree outside git", async () => {
    mkdirSync(join(repo, "pkg"));
    const shared = await prepareSubagentWorkspace({ id: "shared-1", cwd: join(repo, "pkg"), session: "parent", isolation: "shared" });
    expect(shared).toEqual({ isolation: "shared", source: repo, checkout: repo, cwd: join(repo, "pkg") });
    expect(git(repo, "worktree", "list").trim().split("\n")).toHaveLength(1);
    const plain = join(root, "plain-worktree");
    mkdirSync(plain);
    await expect(prepareSubagentWorkspace({ id: "plain-2", cwd: plain, session: "parent", isolation: "worktree" }))
      .rejects.toThrow('isolation "worktree" needs a git repository; use "shared".');
  });

  it("points a workspace package link at the child's checkout and keeps other dependencies linked (F2)", async () => {
    mkdirSync(join(repo, "packages", "lib"), { recursive: true });
    writeFileSync(join(repo, "packages", "lib", "index.js"), "module.exports = 'v1';\n");
    git(repo, "add", "packages");
    symlinkSync(join(repo, "packages", "lib"), join(repo, "node_modules", "lib"), linkType);
    mkdirSync(join(repo, "node_modules", "@scope"), { recursive: true });
    symlinkSync(join(repo, "packages", "lib"), join(repo, "node_modules", "@scope", "lib"), linkType);
    const workspace = await prepare("workspace-pkg");
    writeFileSync(join(workspace.checkout, "packages", "lib", "index.js"), "module.exports = 'child';\n");
    for (const link of ["node_modules/lib/index.js", "node_modules/@scope/lib/index.js"]) {
      expect(readFileSync(join(workspace.checkout, link), "utf8")).toBe("module.exports = 'child';\n");
    }
    expect(lstatSync(join(workspace.checkout, "node_modules")).isSymbolicLink()).toBe(false);
    expect(realpathSync(join(workspace.checkout, "node_modules", "dep"))).toBe(join(repo, "node_modules", "dep"));
    expect(workspace.linked).toContain("node_modules");
  });

  it("points a workspace package link at the checkout when the source is spelled differently from its real path (F2)", async () => {
    mkdirSync(join(repo, "packages", "lib"), { recursive: true });
    symlinkSync(join(repo, "packages", "lib"), join(repo, "node_modules", "lib"), linkType);
    const alias = join(root, "alias");
    symlinkSync(repo, alias, linkType);
    const checkout = join(root, "checkout");
    mkdirSync(join(checkout, "packages", "lib"), { recursive: true });
    writeFileSync(join(checkout, "packages", "lib", "index.js"), "module.exports = 'child';\n");
    await linkDependencies(alias, checkout);
    expect(readFileSync(join(checkout, "node_modules", "lib", "index.js"), "utf8")).toBe("module.exports = 'child';\n");
  });

  it("refuses a worktree for a virtualenv with an editable install of the project", async () => {
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n.venv/\n");
    const site = join(repo, ".venv", "lib", "python3.12", "site-packages");
    mkdirSync(site, { recursive: true });
    writeFileSync(join(site, "__editable__.app-0.1.pth"), `${join(repo, "src")}\n`);
    await expect(prepareSubagentWorkspace({ id: "venv-1", cwd: repo, session: "parent", isolation: "worktree" }))
      .rejects.toThrow('isolation "worktree" cannot isolate editable installs in .venv; use "shared".');
  });

  it("rebases a conflicting checkout onto the current project so the resolved change applies without markers", async () => {
    const workspace = await prepare("rebase-1");
    writeFileSync(join(workspace.checkout, "a.txt"), "one\nchild\nthree\nfour\nfive\n");
    writeFileSync(join(repo, "a.txt"), "one\nmain\nthree\nfour\nfive\n");
    expect((await integrateSubagentWorkspace(workspace, { label: "subagent:test" })).status).toBe("conflict");
    const rebased = await rebaseSubagentWorkspace(workspace);
    created.push(rebased.workspace);
    expect(rebased.conflicts).toEqual(["a.txt"]);
    expect(rebased.workspace.base).not.toBe(workspace.base);
    expect(readFileSync(join(workspace.checkout, "a.txt"), "utf8")).toContain("<<<<<<<");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("one\nmain\nthree\nfour\nfive\n");
    writeFileSync(join(workspace.checkout, "a.txt"), "one\nmain and child\nthree\nfour\nfive\n");
    const applied = await integrateSubagentWorkspace(rebased.workspace, { label: "subagent:test", force: true });
    expect(applied.status).toBe("applied");
    expect(applied.markers).toBeUndefined();
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("one\nmain and child\nthree\nfour\nfive\n");
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("uncommitted\n");
  });

  it("ignores GIT_DIR and GIT_WORK_TREE that point at another repository", async () => {
    const other = join(root, "other");
    git(root, "init", "-q", other);
    vi.stubEnv("GIT_DIR", join(other, ".git"));
    vi.stubEnv("GIT_WORK_TREE", other);
    try {
      const workspace = await prepare("env-1");
      writeFileSync(join(workspace.checkout, "c.txt"), "from child\n");
      expect((await integrateSubagentWorkspace(workspace, { label: "subagent:test", force: true })).status).toBe("applied");
    } finally {
      vi.unstubAllEnvs();
    }
    expect(readFileSync(join(repo, "c.txt"), "utf8")).toBe("from child\n");
    expect(existsSync(join(other, "c.txt"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("does not run the project's post-checkout hook for a child checkout", async () => {
    const marker = join(root, "hook-ran");
    const hook = join(repo, ".git", "hooks", "post-checkout");
    writeFileSync(hook, `#!/bin/sh\ntouch "${marker}"\n`);
    chmodSync(hook, 0o755);
    const workspace = await prepare("hooks-1");
    writeFileSync(join(workspace.checkout, "a.txt"), "one\nchild\nthree\nfour\nfive\n");
    writeFileSync(join(repo, "a.txt"), "one\nmain\nthree\nfour\nfive\n");
    created.push((await rebaseSubagentWorkspace(workspace)).workspace);
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses a worktree when the project has submodules", async () => {
    writeFileSync(join(repo, ".gitmodules"), '[submodule "lib"]\n\tpath = lib\n\turl = https://example.test/lib.git\n');
    await expect(prepareSubagentWorkspace({ id: "submodule-1", cwd: repo, session: "parent", isolation: "worktree" }))
      .rejects.toThrow('isolation "worktree" does not support submodules yet; use "shared".');
  });

  it("links at most 256 dependency directories and lists the rest as dropped", async () => {
    for (let index = 0; index < 300; index += 1) mkdirSync(join(repo, `pkg-${index}`, "node_modules"), { recursive: true });
    const workspace = await prepare("links-1");
    expect(workspace.linked).toHaveLength(256);
    expect((workspace as PreparedWorkspace).dropped).toHaveLength(45);
  });

  it.skipIf(process.platform === "win32")("keeps the mode of a merged file and leaves no temporary files", async () => {
    writeFileSync(join(repo, "run.sh"), "echo one\n");
    chmodSync(join(repo, "run.sh"), 0o755);
    git(repo, "add", "run.sh");
    const workspace = await prepare("mode-1");
    writeFileSync(join(workspace.checkout, "run.sh"), "echo child\n");
    expect((await integrateSubagentWorkspace(workspace, { label: "subagent:test", force: true })).status).toBe("applied");
    expect(statSync(join(repo, "run.sh")).mode & 0o777).toBe(0o755);
    expect(readdirSync(repo).filter((name) => /\.clai-.*\.tmp$/.test(name))).toEqual([]);
  });

  it("keeps checkout on conflict when a pending held file is renamed or rebase markers remain", async () => {
    const workspace = await prepare("pending-1");
    writeFileSync(join(workspace.checkout, "renamed.ts"), "export const x = 1;\n");
    const missing = await integrateSubagentWorkspace(workspace, { label: "subagent:test", force: true, pending: ["held.ts"] });
    expect(missing).toMatchObject({ status: "conflict", conflicts: ["held.ts"], strays: ["held.ts"] });
    expect(missing.detail).toContain("renamed or removed");
    writeFileSync(join(repo, "a.txt"), "parent\n");
    git(repo, "add", "a.txt");
    git(repo, "commit", "-m", "parent edit");
    writeFileSync(join(workspace.checkout, "a.txt"), "child\n");
    await rebaseSubagentWorkspace(workspace);
    const unresolved = await integrateSubagentWorkspace(workspace, { label: "subagent:test", force: true });
    expect(unresolved).toMatchObject({ status: "conflict", conflicts: ["a.txt"] });
    expect(unresolved.detail).toContain("Unresolved rebase conflicts");
  });
});

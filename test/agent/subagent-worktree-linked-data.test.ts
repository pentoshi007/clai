import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { executeImplementCall, prepareImplementCall, type ImplementCallContext } from "../../src/agent/subagents/implement-tools.js";
import { normalizeScope } from "../../src/agent/subagents/scope.js";
import { prepareSubagentWorkspace, removeSubagentWorkspace } from "../../src/agent/subagents/workspace.js";
import type { SubagentWorkspace } from "../../src/agent/subagents/types.js";
import { runToolCall } from "../../src/tools/registry.js";

const hasGit = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const git = (cwd: string, ...args: string[]): void => {
  execFileSync("git", args, { cwd, stdio: "ignore" });
};

describe.skipIf(!hasGit)("worktree children behind a linked data directory", { timeout: 30_000 }, () => {
  let root: string;
  let repo: string;
  let previousDataDir: string | undefined;
  let workspace: SubagentWorkspace | undefined;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "clai-linked-data-")));
    repo = join(root, "repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(root, "real-data"));
    symlinkSync(join(root, "real-data"), join(root, "data-link"), process.platform === "win32" ? "junction" : "dir");
    previousDataDir = process.env.CLAI_DATA_DIR;
    process.env.CLAI_DATA_DIR = join(root, "data-link");
    git(root, "init", "-q", repo);
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "user.name", "Test");
    writeFileSync(join(repo, "src/app.ts"), "export const app = 1;\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");
  });

  afterEach(async () => {
    if (workspace) await removeSubagentWorkspace(workspace);
    workspace = undefined;
    if (previousDataDir === undefined) delete process.env.CLAI_DATA_DIR;
    else process.env.CLAI_DATA_DIR = previousDataDir;
    rmSync(root, { recursive: true, force: true });
  });

  it("writes new and existing files in the checkout", async () => {
    workspace = await prepareSubagentWorkspace({ id: "linked-data-child", cwd: repo, session: "parent", isolation: "worktree" });
    const context: ImplementCallContext = { workspace, scope: normalizeScope(["src"], workspace.source), authorize: async () => true };
    const calls = [
      { name: "fs.write", args: { path: "src/new.ts", content: "export const created = true;\n" } },
      { name: "fs.edit", args: { path: "src/app.ts", oldText: "app = 1", newText: "app = 2" } },
    ];
    for (const call of calls) {
      const prepared = await prepareImplementCall(context, call);
      await expect(executeImplementCall(context, prepared, runToolCall, {})).resolves.toMatchObject({ ok: true });
    }
    expect(readFileSync(join(workspace.checkout, "src/new.ts"), "utf8")).toBe("export const created = true;\n");
    expect(readFileSync(join(workspace.checkout, "src/app.ts"), "utf8")).toBe("export const app = 2;\n");
    expect(existsSync(join(repo, "src/new.ts"))).toBe(false);
  });

  it("still refuses writes outside the checkout", async () => {
    workspace = await prepareSubagentWorkspace({ id: "linked-data-outside", cwd: repo, session: "parent", isolation: "worktree" });
    const context: ImplementCallContext = { workspace, scope: normalizeScope(["src"], workspace.source), authorize: async () => true };
    await expect(prepareImplementCall(context, { name: "fs.write", args: { path: resolve("/etc/hosts"), content: "x" } })).rejects.toThrow(/outside your workspace/);
  });
});

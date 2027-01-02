import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/os/git-executable.js", async (load) => {
  const actual = await load<typeof import("../../src/os/git-executable.js")>();
  return { ...actual, gitExecutable: vi.fn(actual.gitExecutable) };
});
vi.mock("../../src/agent/subagents/workspace-git.js", async (load) => {
  const actual = await load<typeof import("../../src/agent/subagents/workspace-git.js")>();
  return { ...actual, snapshotTree: vi.fn(actual.snapshotTree) };
});

import { ChangeJournal } from "../../src/agent/subagents/change-journal.js";
import { claimOwnerId, ClaimRegistry, type ClaimPorts } from "../../src/agent/subagents/claims.js";
import { executeImplementCall, prepareImplementCall, type ImplementCallContext } from "../../src/agent/subagents/implement-tools.js";
import { normalizeScope } from "../../src/agent/subagents/scope.js";
import { SharedCommands, type SharedCommandsInput } from "../../src/agent/subagents/shared-commands.js";
import { captureShellChanges } from "../../src/agent/subagents/shell-capture.js";
import type { SubagentWorkspace } from "../../src/agent/subagents/types.js";
import { snapshotTree } from "../../src/agent/subagents/workspace-git.js";
import { acquireVerificationLane, laneHolder } from "../../src/agent/subagents/verification-lane.js";
import { gitExecutable } from "../../src/os/git-executable.js";
import { fileVersions } from "../../src/tools/fs/file-versions.js";
import { fileKey } from "../../src/tools/fs.js";
import { runToolCall } from "../../src/tools/registry.js";
import type { ToolRunOptions } from "../../src/tools/tool-types.js";
import { SubagentMcp } from "../../src/agent/subagents/worker-mcp.js";
import { fileMcpRuntime } from "../helpers/mcp-file-server.js";

const posix = process.platform !== "win32";
const MIB = 1024 * 1024;
const NOT_JOURNALED = "Shell edits are not journaled here, so discard cannot revert them. Prefer the fs tools.";
const SELF = { session: "capture-session", id: "self", title: "Capture" };
const SIBLING = { session: "capture-session", id: "other", title: "Database layer" };
const dirs: string[] = [];

const temporary = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, stdio: "pipe" }).toString("utf8");

const nodeWrite = (path: string, text: string): string => `node -e "require('fs').writeFileSync('${path}', '${text}')"`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean): Promise<void> {
  for (let waited = 0; !condition(); waited += 20) {
    if (waited > 10_000) throw new Error("condition not reached");
    await sleep(20);
  }
}

function repository(): string {
  const root = temporary("clai-capture-");
  git(root, "init", "-q");
  for (const [key, value] of [["user.email", "test@example.com"], ["user.name", "test"], ["core.autocrlf", "false"]]) git(root, "config", key!, value!);
  mkdirSync(join(root, "src/db"), { recursive: true });
  writeFileSync(join(root, "src/a.ts"), "alpha\n");
  writeFileSync(join(root, "src/b.ts"), "beta\n");
  writeFileSync(join(root, "src/db/schema.ts"), "schema\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
  return root;
}

describe("shell change capture", () => {
  let root: string;
  let journalDir: string;
  let journal: ChangeJournal;
  let registry: ClaimRegistry;
  let claims: ClaimPorts;
  let notices: string[];
  const self = claimOwnerId(SELF);

  const input = (extra: Partial<SharedCommandsInput> = {}): SharedCommandsInput => ({
    root, title: SELF.title, writer: 'subagent "Capture" (self)', journal, claims, notify: (text) => notices.push(text), ...extra,
  });

  const workspace = (): SubagentWorkspace => ({ isolation: "shared", source: root, checkout: root, cwd: root });

  const context = (commands: SharedCommands): ImplementCallContext => ({
    workspace: workspace(), scope: normalizeScope(["src/a.ts"], root), authorize: async () => true,
    checkClaims: claims.check, grantClaims: claims.grant, claimOwner: claims.ownerOf, journal, commands,
  });

  async function shell(ctx: ImplementCallContext, command: string, options: ToolRunOptions = {}) {
    const call = await prepareImplementCall(ctx, { name: "shell.exec", args: { command } });
    return executeImplementCall(ctx, call, runToolCall, options);
  }

  const index = () => JSON.parse(readFileSync(join(journalDir, "index.json"), "utf8")) as { files: Record<string, { via: string; foreign?: true }> };
  const text = (path: string): string => readFileSync(join(root, path), "utf8");

  beforeEach(async () => {
    root = repository();
    journalDir = join(temporary("clai-capture-journal-"), "child");
    journal = await ChangeJournal.open(journalDir, root);
    registry = new ClaimRegistry();
    await registry.reserve(SELF, { root, scope: normalizeScope(["src/a.ts"], root), sharedFiles: [], claims: [], fixed: false, isolation: "shared" });
    await registry.reserve(SIBLING, { root, scope: normalizeScope(["src/db"], root), sharedFiles: [], claims: [], fixed: false, isolation: "shared" });
    claims = {
      check: (paths, tool) => registry.check(self, paths, tool),
      grant: (paths, tool) => registry.grant(self, paths, tool),
      ownerOf: (path, includeDescendants = false) => registry.ownerOf(path, { includeDescendants, except: self }),
    };
    notices = [];
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.mocked(snapshotTree).mockReset();
    vi.mocked(gitExecutable).mockReset();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(!posix)("journals sed -i, a heredoc and a script that rewrites two files with via shell, and reverts them", async () => {
    const ctx = context(new SharedCommands(input()));
    const sed = process.platform === "darwin" ? "sed -i '' 's/alpha/ALPHA/' src/a.ts" : "sed -i 's/alpha/ALPHA/' src/a.ts";
    expect((await shell(ctx, sed)).output).toContain("Changed by this command: src/a.ts.");
    expect((await shell(ctx, "cat > src/new.ts <<'EOF'\nfresh\nEOF")).output).toContain("Changed by this command: src/new.ts.");
    writeFileSync(join(root, "rewrite.sh"), "echo B > src/b.ts\necho notes > notes.md\n");
    git(root, "add", "rewrite.sh");
    expect((await shell(ctx, "sh rewrite.sh")).output).toContain("Changed by this command: notes.md, src/b.ts.");
    expect(Object.fromEntries(Object.entries(index().files).map(([path, entry]) => [path, entry.via]))).toEqual({
      "src/a.ts": "shell", "src/new.ts": "shell", "src/b.ts": "shell", "notes.md": "shell",
    });
    expect(registry.claims(self).sort()).toEqual([join(root, "notes.md"), join(root, "src/b.ts"), join(root, "src/new.ts")].sort());
    const { reverted } = await journal.revert("capture test");
    expect(reverted.sort()).toEqual(["notes.md", "src/a.ts", "src/b.ts", "src/new.ts"]);
    expect([text("src/a.ts"), text("src/b.ts"), existsSync(join(root, "src/new.ts")), existsSync(join(root, "notes.md"))]).toEqual(["alpha\n", "beta\n", false, false]);
  });

  it("leaves out and reports a path another agent's fs tool wrote during the command", async () => {
    const sibling = 'subagent "Database layer" (other)';
    const commands = new SharedCommands(input());
    const { note } = await commands.run("node build.js", "shell", async () => {
      writeFileSync(join(root, "src/b.ts"), "mine\n");
      writeFileSync(join(root, "src/c.ts"), "theirs\n");
      fileVersions.noteWrite(fileKey(join(root, "src/c.ts")), sibling);
    });
    expect(note?.split("\n")).toEqual(["Changed by this command: src/b.ts.", `Also changed by ${sibling} during this command: src/c.ts.`]);
    expect(journal.changes().map(({ path }) => path)).toEqual(["src/b.ts"]);
  });

  it("journals and reports a change to a sibling-owned file and does not restore it", async () => {
    const commands = new SharedCommands(input());
    const { note } = await commands.run("node generate.js", "shell", async () => {
      writeFileSync(join(root, "src/db/schema.ts"), "changed\n");
      writeFileSync(join(root, "src/b.ts"), "mine\n");
    });
    expect(note).toContain('Not yours: src/db/schema.ts (owned by "Database layer"). Recorded for review; tell the parent with main.send.');
    expect(index().files["src/db/schema.ts"]).toMatchObject({ via: "shell", foreign: true });
    expect(journal.changes()).toContainEqual({ path: "src/db/schema.ts", change: "modified", additions: 1, deletions: 1 });
    expect(registry.claims(self)).toEqual([join(root, "src/b.ts")]);
    const { kept } = await journal.revert("capture test");
    expect(kept).toContain("src/db/schema.ts");
    expect([text("src/db/schema.ts"), text("src/b.ts")]).toEqual(["changed\n", "beta\n"]);
  });

  it("does not snapshot an untracked file over 2 MiB", async () => {
    writeFileSync(join(root, "big.bin"), Buffer.alloc(3 * MIB, 1));
    const capture = await captureShellChanges({
      root, run: async () => {
        writeFileSync(join(root, "big.bin"), Buffer.alloc(3 * MIB, 2));
        writeFileSync(join(root, "src/b.ts"), "mine\n");
      },
    });
    expect(capture.changes?.map(({ path }) => path)).toEqual(["src/b.ts"]);
    expect(vi.mocked(snapshotTree).mock.calls[0]?.[1]).toContain("big.bin");
  });

  it("passes more than 64 excludes to git on stdin", async () => {
    const names = Array.from({ length: 70 }, (_value, number) => `untracked-${number}.txt`);
    for (const name of names) writeFileSync(join(root, name), "x\n");
    writeFileSync(join(root, "kept.txt"), "kept\n");
    const tree = await snapshotTree(root, names);
    expect(git(root, "ls-tree", "-r", "--name-only", tree).split("\n").filter(Boolean)).toEqual(["kept.txt", "src/a.ts", "src/b.ts", "src/db/schema.ts"]);
  });

  it("switches capture off at slowMs 0, says so once, and keeps free writes running and sibling writes refused", async () => {
    const ctx = context(new SharedCommands(input({ slowMs: 0 })));
    const first = await shell(ctx, nodeWrite("src/b.ts", "one"));
    expect(first.output).toMatch(/Shell change tracking is off for this run \(the snapshot took \d+\.\d s\)\. Prefer the fs tools for edits so they stay revertible\./);
    const calls = vi.mocked(snapshotTree).mock.calls.length;
    const second = await shell(ctx, nodeWrite("src/free.ts", "two"));
    expect(second.output).not.toContain("Shell change tracking is off");
    expect([text("src/b.ts"), text("src/free.ts")]).toEqual(["one", "two"]);
    expect(vi.mocked(snapshotTree).mock.calls.length).toBe(calls);
    await expect(prepareImplementCall(ctx, { name: "shell.exec", args: { command: "echo x > src/db/schema.ts" } }))
      .rejects.toThrow(`Write denied: ${join(root, "src/db/schema.ts")} belongs to subagent "Database layer" (other).`);
    expect(journal.changes()).toEqual([]);
  });

  it.skipIf(!posix)("still journals a file written before the command was stopped", async () => {
    const controller = new AbortController();
    const ctx = context(new SharedCommands(input()));
    const running = shell(ctx, "sh -c 'echo a > src/f.ts; sleep 30'", { signal: controller.signal });
    await until(() => existsSync(join(root, "src/f.ts")));
    controller.abort();
    await expect(running).rejects.toThrow();
    expect(journal.changes()).toContainEqual(expect.objectContaining({ path: "src/f.ts", change: "added" }));
    await journal.revert("capture test");
    expect(existsSync(join(root, "src/f.ts"))).toBe(false);
  }, 20_000);

  it("reports that edits were not recorded when the second snapshot fails", async () => {
    const actual = await vi.importActual<typeof import("../../src/agent/subagents/workspace-git.js")>("../../src/agent/subagents/workspace-git.js");
    vi.mocked(snapshotTree).mockImplementationOnce(actual.snapshotTree).mockRejectedValueOnce(new Error("disk full"));
    const { note } = await new SharedCommands(input()).run("node build.js", "shell", async () => writeFileSync(join(root, "src/b.ts"), "mine\n"));
    expect(note).toBe("Edits made by this command were not recorded: disk full.");
    expect(journal.changes()).toEqual([]);
  });

  it("switches capture off after a later snapshot takes longer than slowMs", async () => {
    const actual = await vi.importActual<typeof import("../../src/agent/subagents/workspace-git.js")>("../../src/agent/subagents/workspace-git.js");
    vi.mocked(snapshotTree).mockImplementationOnce(actual.snapshotTree).mockImplementationOnce(async (...args) => {
      await sleep(2_500);
      return actual.snapshotTree(...args);
    });
    const commands = new SharedCommands(input({ slowMs: 2_000 }));
    const first = await commands.run("node one.js", "shell", async () => writeFileSync(join(root, "src/b.ts"), "mine\n"));
    expect(first.note).toMatch(/^Shell change tracking is off for this run \(the snapshot took \d+\.\d s\)\.[^\n]*\nChanged by this command: src\/b\.ts\.$/);
    const calls = vi.mocked(snapshotTree).mock.calls.length;
    const second = await commands.run("node two.js", "shell", async () => writeFileSync(join(root, "src/c.ts"), "later\n"));
    expect(second.note).toBeUndefined();
    expect(vi.mocked(snapshotTree).mock.calls.length).toBe(calls);
    expect(journal.changes().map(({ path }) => path)).toEqual(["src/b.ts"]);
  }, 20_000);

  it("skips capture with the not-journaled notice when the root is the home folder", async () => {
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    const ctx = context(new SharedCommands(input()));
    expect((await shell(ctx, nodeWrite("src/b.ts", "home"))).output).toContain(NOT_JOURNALED);
    expect((await shell(ctx, nodeWrite("src/b.ts", "again"))).output).not.toContain(NOT_JOURNALED);
    expect(snapshotTree).not.toHaveBeenCalled();
    expect(text("src/b.ts")).toBe("again");
  });

  it("skips capture with the not-journaled notice when git is not installed", async () => {
    vi.mocked(gitExecutable).mockReturnValue(undefined);
    const ctx = context(new SharedCommands(input()));
    expect((await shell(ctx, nodeWrite("src/b.ts", "no git"))).output).toContain(NOT_JOURNALED);
    expect(snapshotTree).not.toHaveBeenCalled();
  });

  it("lets an install wait for the lane and journals its manifest and lockfile changes without claiming them", async () => {
    writeFileSync(join(root, "package.json"), '{"name":"app"}\n');
    git(root, "add", "package.json");
    git(root, "commit", "-qm", "manifest");
    const held = await acquireVerificationLane(root, laneHolder("Database layer", "npm test"), new AbortController().signal, () => undefined);
    const install = new SharedCommands(input()).run("npm install left-pad", "shell", async () => {
      writeFileSync(join(root, "package.json"), '{"name":"app","dependencies":{"left-pad":"1.3.0"}}\n');
      writeFileSync(join(root, "package-lock.json"), '{"lockfileVersion":3}\n');
    });
    await sleep(20);
    expect(notices).toEqual(['Waiting for the verification lane (held by "Database layer": npm test)']);
    expect(journal.changes()).toEqual([]);
    held();
    expect((await install).note).toBe("Changed by this command: package-lock.json, package.json.");
    expect(journal.changes().map(({ path, change }) => `${change} ${path}`)).toEqual(["added package-lock.json", "modified package.json"]);
    expect(registry.claims(self)).toEqual([]);
  });

  it("journals a project file edited by an MCP write tool with via mcp", async () => {
    const runtime = await fileMcpRuntime(temporary("clai-capture-mcp-"));
    try {
      const commands = new SharedCommands(input());
      const mcp = new SubagentMcp(runtime, { mode: "implement", authorize: async () => true, claims: { workspace: workspace(), check: claims.check, grant: claims.grant, commands } });
      const path = join(root, "src/b.ts");
      const result = await mcp.run({ name: "mcp.call", args: { name: "mcp.files.write_file", arguments: { path, content: "from mcp\n" } } }, {});
      expect(result.output).toContain(`Claimed ${path}.\nChanged by this command: src/b.ts.`);
      expect(index().files["src/b.ts"]?.via).toBe("mcp");
      await journal.revert("capture test");
      expect(text("src/b.ts")).toBe("beta\n");
    } finally {
      await runtime.closeAll();
    }
  });
});

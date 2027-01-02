import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { permissionShellSyntax } from "../../src/safety/shell-permission-words.js";
import { shellFilesystemEffects } from "../../src/safety/shell-filesystem-effects.js";
import { HackerScopeGuard } from "../../src/agent/subagents/hacker-scope-guard.js";
import { prepareHackerCall, type HackerCallContext } from "../../src/agent/subagents/hacker-tools.js";
import { HackerReferenceGate } from "../../src/agent/subagents/hacker-references.js";
import { assignmentMessage } from "../../src/agent/subagents/worker-history.js";
import { buildHackerWorkerSystem } from "../../src/agent/subagents/hacker-worker-core.js";
import type { HackerSubagentRole } from "../../src/agent/subagents/hacker-types.js";
import type { SubagentRun } from "../../src/agent/subagents/types.js";

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function guardFixture(role: HackerSubagentRole, options: { projectRoot?: string; windowsShell?: boolean; nestedTarget?: boolean } = {}) {
  const base = tempDir("clai-xos-");
  const projectRoot = options.projectRoot ?? join(base, "main-project");
  const targetDir = options.nestedTarget ? join(projectRoot, "engagement") : join(base, "target");
  const runDir = join(targetDir, ".clai-orchestration", "runs", "child-1");
  const sharedDir = join(targetDir, "shared");
  mkdirSync(runDir, { recursive: true });
  mkdirSync(sharedDir, { recursive: true });
  mkdirSync(join(targetDir, "surfaces"), { recursive: true });
  mkdirSync(join(targetDir, "evidence"), { recursive: true });
  mkdirSync(join(projectRoot, "src"), { recursive: true });
  const guard = new HackerScopeGuard({
    role, targetDir, projectRoot, runDir, sharedDir, ownedSurfaceIds: ["S-001"], parentFindingIds: ["F-01"],
    sessionId: "sess-1", windowsShell: options.windowsShell, loadScope: async () => undefined,
  });
  return { base, projectRoot, targetDir, runDir, sharedDir, guard };
}

function callContext(fixture: ReturnType<typeof guardFixture>, role: HackerSubagentRole): HackerCallContext {
  return {
    role, targetDir: fixture.targetDir, runDir: fixture.runDir, sharedDir: fixture.sharedDir,
    ownedSurfaceIds: ["S-001"], parentFindingIds: ["F-01"], requiredReferences: [], sessionId: "sess-1",
    scopeGuard: fixture.guard, references: new HackerReferenceGate(),
  };
}

describe("Windows cmd.exe shell lexing and filesystem effects", () => {
  it("preserves backslash paths and marks %VAR% expansions dynamic in Windows mode", () => {
    const syntax = permissionShellSyntax("echo hi > C:\\work\\project\\src\\out.txt", { windowsShell: true });
    expect(syntax.segments[0]?.words.map((word) => word.value)).toEqual(["echo", "hi", ">", "C:\\work\\project\\src\\out.txt"]);

    const write = shellFilesystemEffects("echo hi > C:\\work\\project\\src\\out.txt", "C:\\work", 0, { windowsShell: true });
    expect(write.writes).toHaveLength(1);
    expect(write.writes[0]).toMatchObject({ path: "C:\\work\\project\\src\\out.txt", dynamic: false });

    const envWrite = shellFilesystemEffects('echo hi > "%TEMP%\\out.txt"', "C:\\work", 0, { windowsShell: true });
    expect(envWrite.writes[0]?.dynamic).toBe(true);

    const del = shellFilesystemEffects("C:\\tools\\rm.exe C:\\work\\a.txt", "C:\\work", 0, { windowsShell: true });
    expect(del.deletes.map((entry) => entry.path)).toEqual(["C:\\work\\a.txt"]);
  });

  it("handles cmd builtins, cmd /c nesting and ^ escapes in Windows mode", () => {
    const copy = shellFilesystemEffects("copy a.txt C:\\dest\\b.txt", "C:\\work", 0, { windowsShell: true });
    expect(copy.writes.map((entry) => entry.path)).toEqual(["C:\\dest\\b.txt"]);

    const move = shellFilesystemEffects("move a.txt C:\\dest\\b.txt", "C:\\work", 0, { windowsShell: true });
    expect(move.writes.map((entry) => entry.path)).toEqual(["C:\\dest\\b.txt"]);
    expect(move.deletes.map((entry) => entry.path)).toEqual(["a.txt"]);

    const md = shellFilesystemEffects("md C:\\newdir", "C:\\work", 0, { windowsShell: true });
    expect(md.writes[0]).toMatchObject({ path: "C:\\newdir", mkdir: true });

    const nested = shellFilesystemEffects('cmd /c "echo hi > C:\\work\\nested.txt"', "C:\\work", 0, { windowsShell: true });
    expect(nested.writes.map((entry) => entry.path)).toEqual(["C:\\work\\nested.txt"]);

    const escaped = shellFilesystemEffects("echo a ^> b.txt", "C:\\work", 0, { windowsShell: true });
    expect(escaped.writes).toEqual([]);
  });

  it("keeps POSIX backslash escaping and single-quote behavior by default", () => {
    const syntax = permissionShellSyntax("echo my\\ file.txt 'a b'");
    expect(syntax.segments[0]?.words.map((word) => word.value)).toEqual(["echo", "my file.txt", "a b"]);
  });
});

describe("hacker worker path resolution and cross-OS scope guard", () => {
  it("resolves evidence and leading ./ project containers under targetDir while shell cwd stays in runDir", async () => {
    const fixture = guardFixture("hacker_tester");
    const ctx = callContext(fixture, "hacker_tester");
    const inputs = process.platform === "win32"
      ? ["evidence/probe.txt", "./evidence/probe.txt", ".\\evidence\\probe.txt"]
      : ["evidence/probe.txt", "./evidence/probe.txt"];
    for (const input of inputs) {
      const call = await prepareHackerCall(ctx, { name: "fs.read", args: { path: input } });
      expect(call.args.path).toBe(join(fixture.targetDir, "evidence", "probe.txt"));
    }
    const surface = await prepareHackerCall(ctx, { name: "fs.write", args: { path: "./surfaces/S-001.md", content: "x" } });
    expect(surface.args.path).toBe(join(fixture.targetDir, "surfaces", "S-001.md"));
    const note = await prepareHackerCall(ctx, { name: "fs.write", args: { path: "./notes/a.md", content: "x" } });
    expect(note.args.path).toBe(join(fixture.runDir, "notes", "a.md"));

    const shell = await prepareHackerCall(ctx, { name: "shell.exec", args: { command: "pwd" } });
    expect(shell.args.cwd).toBe(fixture.runDir);
    const shellCwd = await prepareHackerCall(ctx, { name: "shell.exec", args: { command: "pwd", cwd: "evidence" } });
    expect(shellCwd.args.cwd).toBe(join(fixture.targetDir, "evidence"));

    const evidenceWrite = await prepareHackerCall(ctx, { name: "fs.write", args: { path: "evidence/draft-1.txt", content: "proof" } });
    await expect(fixture.guard.authorize(evidenceWrite)).resolves.toBeTypeOf("function");
  });

  it("keeps the worker runDir writable when targetDir nests inside projectRoot while blocking project and metadata files", async () => {
    const fixture = guardFixture("hacker_recon", { nestedTarget: true });
    await expect(fixture.guard.authorize({ name: "fs.write", args: { path: join(fixture.runDir, "notes.md"), content: "ok" } })).resolves.toBeTypeOf("function");
    await expect(fixture.guard.authorize({ name: "fs.write", args: { path: join(fixture.runDir, "meta.json"), content: "{}" } })).rejects.toThrow(/Write denied/);
    await expect(fixture.guard.authorize({ name: "fs.write", args: { path: join(fixture.projectRoot, "src", "cli.ts"), content: "x" } })).rejects.toThrow(/main project folder/);
    await expect(fixture.guard.authorize({ name: "fs.write", args: { path: join(fixture.targetDir, "ledger.md"), content: "x" } })).rejects.toThrow(/Write denied/);
    const outside = tempDir("clai-xos-out-");
    await expect(fixture.guard.authorize({ name: "fs.write", args: { path: join(outside, "tool.conf"), content: "x" } })).resolves.toBeTypeOf("function");
  });

  it("enforces create-new-only shared drafts and in-place owned surfaces matching prompt rules", async () => {
    const fixture = guardFixture("hacker_tester");
    writeFileSync(join(fixture.sharedDir, "existing.txt"), "shared");
    writeFileSync(join(fixture.targetDir, "evidence", "existing.txt"), "ev");
    writeFileSync(join(fixture.targetDir, "surfaces", "S-001-login.md"), "surface");
    await expect(fixture.guard.authorize({ name: "fs.write", args: { path: join(fixture.sharedDir, "existing.txt"), content: "new" } })).rejects.toThrow(/existing shared work/);
    await expect(fixture.guard.authorize({ name: "fs.write", args: { path: join(fixture.targetDir, "evidence", "existing.txt"), content: "new" } })).rejects.toThrow(/existing shared work/);
    await expect(fixture.guard.authorize({ name: "fs.write", args: { path: join(fixture.sharedDir, "new.txt"), content: "new" } })).resolves.toBeTypeOf("function");
    await expect(fixture.guard.authorize({ name: "fs.write", args: { path: join(fixture.targetDir, "surfaces", "S-001-login.md"), content: "updated" } })).resolves.toBeTypeOf("function");
  });

  it("blocks cd-based and dynamic shell writes into projectRoot and unresolved terminal.send relative writes", async () => {
    const fixture = guardFixture("hacker_recon", { windowsShell: true });
    const { guard, runDir, projectRoot } = fixture;
    await expect(guard.authorize({ name: "shell.exec", args: { command: `cd "${projectRoot}" && echo x > rel.txt`, cwd: runDir } })).rejects.toThrow(/main project folder/);
    await expect(guard.authorize({ name: "shell.exec", args: { command: 'cd "$UNKNOWN_DIR" && echo x > rel.txt', cwd: runDir } })).rejects.toThrow(/unresolved destination/);
    await expect(guard.authorize({ name: "shell.exec", args: { command: "echo x > %TEMP%\\out.txt", cwd: runDir } })).rejects.toThrow(/unresolved destination/);
    await expect(guard.authorize({ name: "terminal.send", args: { id: "t1", text: "echo x > relative.txt" } })).rejects.toThrow(/unresolved destination/);

    const outside = tempDir("clai-xos-ext-");
    await expect(guard.authorize({ name: "terminal.send", args: { id: "t1", text: `echo x > "${join(outside, "ok.txt")}"` } })).resolves.toBeTypeOf("function");
    await expect(guard.authorize({ name: "shell.exec", args: { command: `echo x > "${join(outside, "ok.txt")}"`, cwd: runDir } })).resolves.toBeTypeOf("function");
  });
});

describe("hacker worker prompt path rules", () => {
  it("states external write allowance, create-new-only shared drafts and accurate path bases", () => {
    const fixture = guardFixture("hacker_tester");
    const run: SubagentRun = {
      id: "child-1", parentSessionId: "sess-1", attempt: 1, status: "running", title: "Test",
      prompt: "Test surfaces", cwd: fixture.projectRoot, targetDir: fixture.targetDir, role: "hacker_tester",
      provider: "openai", model: "test", createdAt: 1, updatedAt: 1, events: [],
    };
    const assignment = assignmentMessage({ run, signal: new AbortController().signal }, fixture.targetDir);
    expect(assignment).toContain(`Main project folder (protected): ${fixture.projectRoot}`);
    expect(assignment).toContain("never overwrite existing files in shared/, evidence/ or findings/");
    expect(assignment).toContain("Shell commands start in your run dir");
    expect(assignment).not.toContain("change global/project settings");
    expect(assignment).not.toContain("anything outside targetDir/scratch");

    const system = buildHackerWorkerSystem("hacker_tester", { compact: false });
    expect(system).not.toContain("Never edit settings or files outside targetDir");
    expect(system).toContain("Outside targetDir you may create or change files, tool caches and system configuration");
  });
});

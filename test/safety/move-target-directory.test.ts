import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HackerScopeGuard } from "../../src/agent/subagents/hacker-scope-guard.js";
import { shellFilesystemEffects } from "../../src/safety/shell-filesystem-effects.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const deleted = (command: string): string[] =>
  shellFilesystemEffects(command, "/work", 0, { windowsShell: false }).deletes.map((entry) => entry.path);

describe("moves that name the destination directory in an option", () => {
  it.each([
    ["mv -t /out a.txt b.txt", ["a.txt", "b.txt"]],
    ["mv -vt /out a.txt b.txt", ["a.txt", "b.txt"]],
    ["mv -t/out a.txt", ["a.txt"]],
    ["mv --target-directory=/out a.txt", ["a.txt"]],
    ["mv --target-directory /out a.txt", ["a.txt"]],
    ["mv a.txt b.txt /out", ["a.txt", "b.txt"]],
    ["mv -- -todo.txt /out", ["-todo.txt"]],
  ])("records every source of `%s` as removed", (command, sources) => {
    expect(deleted(command)).toEqual(sources);
    expect(shellFilesystemEffects(command, "/work").writes.map((entry) => entry.path)).toEqual(["/out"]);
  });

  it.each(["mv -t", "mv -vt", "mv --target-directory"])("stops a worker moving a protected file out with `%s`", async (flags) => {
    const root = mkdtempSync(join(tmpdir(), "clai-move-"));
    dirs.push(root);
    const targetDir = join(root, "target");
    const runDir = join(targetDir, ".clai-orchestration", "runs", "w1");
    mkdirSync(runDir, { recursive: true });
    mkdirSync(join(root, "outside"));
    writeFileSync(join(targetDir, "ledger.md"), "canonical\n");
    const guard = new HackerScopeGuard({
      role: "hacker_tester", targetDir, runDir, sharedDir: join(targetDir, "shared"), ownedSurfaceIds: [], sessionId: "s",
    });
    const command = `${flags} ${join(root, "outside")} ${join(targetDir, "ledger.md")}`;
    await expect(guard.authorize({ name: "shell.exec", args: { command } })).rejects.toThrow(/Write denied/);
  });
});

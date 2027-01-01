import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HackerScopeGuard } from "../../src/agent/subagents/hacker-scope-guard.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function nestedTarget() {
  const projectRoot = mkdtempSync(join(tmpdir(), "clai-nested-"));
  dirs.push(projectRoot);
  const targetDir = join(projectRoot, "engagement");
  const runDir = join(targetDir, ".clai-orchestration", "runs", "w1");
  for (const dir of [runDir, join(targetDir, "shared"), join(targetDir, "surfaces"), join(projectRoot, "src")]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(targetDir, "ledger.md"), "canonical\n");
  const guard = new HackerScopeGuard({
    role: "hacker_recon", projectRoot, targetDir, runDir, sharedDir: join(targetDir, "shared"),
    ownedSurfaceIds: ["S-001"], sessionId: "s",
  });
  const write = (path: string) => guard.authorize({ name: "fs.write", args: { path, content: "x" } });
  return { projectRoot, targetDir, runDir, write };
}

describe("a target folder nested inside the main project", () => {
  it.each(["shared/notes.md", "evidence/probe.txt", "findings/draft.md", "surfaces/S-001-api.md"])(
    "lets a worker write %s", async (path) => {
      const { targetDir, write } = nestedTarget();
      await expect(write(join(targetDir, path))).resolves.toBeTypeOf("function");
    });

  it.each(["ledger.md", "surfaces/S-002-other.md", "report.md"])("keeps %s protected", async (path) => {
    const { targetDir, write } = nestedTarget();
    await expect(write(join(targetDir, path))).rejects.toThrow(/Write denied/);
  });

  it("checks home-relative shell writes against the expanded project path", async () => {
    const { targetDir, runDir } = nestedTarget();
    const guard = new HackerScopeGuard({
      role: "hacker_recon", projectRoot: join(homedir(), "clai-project"), targetDir, runDir,
      sharedDir: join(targetDir, "shared"), ownedSurfaceIds: [], sessionId: "s", windowsShell: false,
    });
    const call = { name: "shell.exec", args: { command: "touch ~/clai-project/report.md" } };
    await expect(guard.authorize(call)).rejects.toThrow(/main project folder/);
  });

  it("keeps the rest of the project protected, including through a link inside the target", async () => {
    const { projectRoot, targetDir, write } = nestedTarget();
    await expect(write(join(projectRoot, "src", "app.ts"))).rejects.toThrow(/main project folder/);
    symlinkSync(join(projectRoot, "src"), join(targetDir, "shared", "link"), "junction");
    await expect(write(join(targetDir, "shared", "link", "app.ts"))).rejects.toThrow(/main project folder/);
  });
});

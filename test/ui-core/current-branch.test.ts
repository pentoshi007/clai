import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { findExecutableSync } from "../../src/os/command.js";
import { gitExecutable } from "../../src/os/git-executable.js";
import { currentGitBranch } from "../../src/ui-core/current-branch.js";

vi.mock("../../src/os/git-executable.js", () => ({ gitExecutable: vi.fn() }));

const { resolveGitExecutable } = await vi.importActual<typeof import("../../src/os/git-executable.js")>("../../src/os/git-executable.js");
const git = resolveGitExecutable(process.platform, findExecutableSync("git"));

describe.skipIf(!git)("current git branch of the status rows", () => {
  let repo: string;

  beforeAll(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "clai-branch-")));
    const run = (...args: string[]) => execFileSync(git!, args, { cwd: repo, stdio: "ignore" });
    run("init", "-q");
    run("symbolic-ref", "HEAD", "refs/heads/feature");
    run("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "init");
  });

  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  it("reads the branch with the resolved git executable", async () => {
    vi.mocked(gitExecutable).mockReturnValue(git);
    expect(await currentGitBranch(repo)).toBe("feature");
  });

  it("reports no branch without running git when git is not installed", async () => {
    vi.mocked(gitExecutable).mockReturnValue(undefined);
    expect(await currentGitBranch(repo)).toBeUndefined();
  });

  it("reports no branch when the resolved executable cannot run", async () => {
    vi.mocked(gitExecutable).mockReturnValue(join(repo, "missing", "git"));
    expect(await currentGitBranch(repo)).toBeUndefined();
  });
});

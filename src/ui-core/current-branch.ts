import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { gitExecutable } from "../os/git-executable.js";

const execFile = promisify(execFileCallback);

export async function currentGitBranch(cwd: string): Promise<string | undefined> {
  const git = gitExecutable();
  if (!git) return undefined;
  try {
    const result = await execFile(git, ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeout: 1500, encoding: "utf8" });
    return result.stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

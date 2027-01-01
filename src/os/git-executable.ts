import { existsSync, realpathSync } from "node:fs";
import { posix } from "node:path";
import { findExecutableSync } from "./command.js";

const DARWIN_SHIM = "/usr/bin/git";
const XCODE_SELECT_LINK = "/var/db/xcode_select_link";
const DEFAULT_DEVELOPER_DIRS = ["/Applications/Xcode.app/Contents/Developer", "/Library/Developer/CommandLineTools"];

let processGit: { readonly path: string | undefined } | undefined;

function selectedDeveloperDir(): string | undefined {
  try {
    return realpathSync(XCODE_SELECT_LINK);
  } catch {
    return undefined;
  }
}

function darwinDeveloperDirs(): string[] {
  const dirs = [process.env.DEVELOPER_DIR?.trim(), selectedDeveloperDir(), ...DEFAULT_DEVELOPER_DIRS];
  return dirs.filter((dir): dir is string => Boolean(dir));
}

export function resolveGitExecutable(
  platform: NodeJS.Platform,
  found: string | undefined,
  options: { readonly developerDirs?: readonly string[]; readonly exists?: (file: string) => boolean } = {},
): string | undefined {
  if (platform !== "darwin" || found !== DARWIN_SHIM) return found;
  const exists = options.exists ?? existsSync;
  return (options.developerDirs ?? darwinDeveloperDirs())
    .filter((dir) => posix.isAbsolute(dir))
    .map((dir) => posix.join(dir, "usr", "bin", "git"))
    .find((git) => git !== DARWIN_SHIM && exists(git));
}

export function gitExecutable(): string | undefined {
  processGit ??= { path: resolveGitExecutable(process.platform, findExecutableSync("git")) };
  return processGit.path;
}

import { lstat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { shellFilesystemEffects } from "../../safety/shell-filesystem-effects.js";
import type { ToolCall } from "../../types.js";

export async function checkWorkspaceTarget(root: string, target: string, allowLinkLeaf = false): Promise<void> {
  const path = relative(root, target);
  const parts = path.split(sep);
  if (!path || isAbsolute(path) || parts[0] === ".." || parts.some(part => /^\.git$/i.test(part))) {
    throw new Error(`Write denied: ${target} is not a project file.`);
  }
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    const info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!info) return;
    if (info.isSymbolicLink() && !(allowLinkLeaf && current === target)) {
      throw new Error(`Write denied: ${target} traverses a symbolic link or junction at ${current}.`);
    }
    if (info.isFile() && info.nlink > 1) throw new Error(`Write denied: ${current} has multiple hard links.`);
  }
}

export function shellWrites(
  call: ToolCall,
  fallback: string,
  options: { readonly windowsShell?: boolean | undefined; readonly unknownCwd?: boolean | undefined } = {},
) {
  const { command, cwd } = call.args;
  if (call.name !== "shell.exec" || typeof command !== "string") return [];
  const effects = shellFilesystemEffects(command, typeof cwd === "string" && cwd ? cwd : fallback, 0, { windowsShell: options.windowsShell });
  const targets = [...effects.writes, ...effects.deletes];
  return targets.map(target =>
    (options.unknownCwd || effects.uncertainCwd) && !isAbsolute(target.path) && !target.homeExpansion
      ? { ...target, dynamic: true }
      : target,
  );
}

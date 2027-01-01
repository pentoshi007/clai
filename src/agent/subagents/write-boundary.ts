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

export const SHELL_TOOLS: ReadonlySet<string> = new Set(["shell.exec", "terminal.start", "terminal.send"]);

export function shellWrites(call: ToolCall, fallback: string, windowsShell = process.platform === "win32") {
  const interactive = call.name === "terminal.send";
  const command = interactive ? call.args.text : call.args.command;
  if (!SHELL_TOOLS.has(call.name) || typeof command !== "string") return [];
  const { cwd } = call.args;
  const effects = shellFilesystemEffects(command, typeof cwd === "string" && cwd ? cwd : fallback, 0, { windowsShell });
  const targets = [...effects.writes, ...effects.deletes];
  return targets.map(target =>
    (interactive || effects.uncertainCwd) && !isAbsolute(target.path) && !target.homeExpansion
      ? { ...target, dynamic: true }
      : target,
  );
}

export function mutationPaths(call: ToolCall): readonly string[] {
  const args = call.args ?? {};
  if (call.name === "fs.writeMany" && Array.isArray(args.files)) {
    return args.files
      .map(file => file && typeof file === "object" ? (file as Record<string, unknown>).path : undefined)
      .filter((path): path is string => typeof path === "string" && Boolean(path.trim()));
  }
  return typeof args.path === "string" && args.path.trim() ? [args.path] : [];
}

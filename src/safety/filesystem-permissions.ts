import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, parse, resolve, sep } from "node:path";
import { safeCwd } from "../os/cwd.js";
import { isOutsideActiveFolder, resolveFsToolPath } from "../tools/fs.js";
import type { ToolCall } from "../types.js";
import { DEFAULT_PERMISSION_MODE, type PermissionMode } from "./permission-mode.js";
import { shellFilesystemEffects, type FilesystemTarget, type ShellFilesystemEffects } from "./shell-filesystem-effects.js";

const writeTools = new Set(["fs.write", "fs.writeMany", "fs.edit", "fs.append", "fs.replaceLines"]);
export type FilesystemPermission = "allow" | "confirm" | undefined;
export type FilesystemPermissionDecision =
  | { readonly permission: "confirm"; readonly reason: string }
  | { readonly permission: "allow" | undefined; readonly reason?: undefined };

function pathsForCall(call: ToolCall): string[] {
  if (call.name !== "fs.writeMany") return typeof call.args.path === "string" ? [call.args.path] : [];
  if (!Array.isArray(call.args.files)) return [];
  return call.args.files.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== "object" || !("path" in entry) || typeof entry.path !== "string") return [];
    return [entry.path];
  });
}

function outsideToolPath(path: string): boolean {
  try { return isOutsideActiveFolder(resolveFsToolPath(path)); }
  catch { return true; }
}

function isMissingPathError(error: unknown): boolean {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
}

function walkPhysically(start: string, components: readonly string[]): string {
  let cursor = start;
  for (const component of components) {
    cursor = resolve(cursor, component);
    try { cursor = realpathSync.native(cursor); }
    catch (error) { if (!isMissingPathError(error)) throw error; }
  }
  return cursor;
}

function physicalDirectory(directory: string): string {
  const root = parse(directory).root;
  if (root) return walkPhysically(realpathSync.native(root), directory.slice(root.length).split(sep));
  return walkPhysically(physicalDirectory(safeCwd()), directory.split(sep));
}

function physicalShellPath(path: string, cwd: string): string {
  const root = parse(path).root;
  const start = root ? realpathSync.native(root) : physicalDirectory(cwd);
  return walkPhysically(start, path.slice(root.length).split(sep));
}

function outsideShellTarget(target: FilesystemTarget): boolean {
  if (target.dynamic) return true;
  let path = target.path;
  if (target.homeExpansion && path === "~") path = homedir();
  else if (target.homeExpansion && path.startsWith("~/")) path = `${homedir()}/${path.slice(2)}`;
  try { return isOutsideActiveFolder(physicalShellPath(path, target.cwd)); }
  catch { return true; }
}

function shellWorkingDirectory(call: ToolCall): string | undefined {
  try { return physicalDirectory(typeof call.args.cwd === "string" ? call.args.cwd : safeCwd()); }
  catch { return undefined; }
}

function moveMayOverwrite({ writes, deletes }: ShellFilesystemEffects): boolean {
  const [destination] = writes;
  if (!destination || writes.length !== 1 || destination.homeExpansion) return true;
  try {
    const parent = physicalShellPath(dirname(destination.path), destination.cwd);
    const path = resolve(parent, basename(destination.path));
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) return false;
    if (!entry.isDirectory()) return true;
    const names = deletes.map(source => basename(source.path));
    if (new Set(names.map(name => name.toLowerCase())).size !== names.length) return true;
    return names.some(name => lstatSync(resolve(path, name), { throwIfNoEntry: false }) !== undefined);
  } catch {
    return true;
  }
}

function directPermission(call: ToolCall, mode: PermissionMode): FilesystemPermissionDecision {
  if (mode === "full-access") return { permission: "allow" };
  const deleting = call.name === "fs.delete";
  if (deleting && mode === "default") {
    return { permission: "confirm", reason: "Default permissions require approval before deleting files." };
  }
  if (!deleting && mode === "allow-all") return { permission: "allow" };
  const paths = pathsForCall(call);
  if (paths.length > 0 && !paths.some(outsideToolPath)) return { permission: "allow" };
  return {
    permission: "confirm",
    reason: deleting
      ? "Auto-allow requires approval when a deletion target cannot be verified to stay inside the active folder."
      : "This operation may write outside the active folder, or its target could not be verified.",
  };
}

function deletionRequiresApproval(effects: ShellFilesystemEffects, mode: PermissionMode): boolean {
  if (effects.uncertainDelete || effects.deletes.some(outsideShellTarget)) return true;
  if (mode !== "default" || !effects.deletes.length) return false;
  return effects.deletes.some(entry => !entry.moved) || moveMayOverwrite(effects);
}

function shellPermission(effects: ShellFilesystemEffects, mode: PermissionMode): FilesystemPermissionDecision {
  if (deletionRequiresApproval(effects, mode)) {
    return {
      permission: "confirm",
      reason: mode === "default"
        ? "Default permissions require approval for commands that may delete files."
        : "Auto-allow requires approval when possible deletions cannot be verified to stay inside the active folder.",
    };
  }
  const deleting = effects.deletes.length > 0;
  if (mode === "allow-all") return { permission: deleting ? "allow" : undefined };
  if (effects.uncertainWrite || effects.writes.some(outsideShellTarget)) {
    return { permission: "confirm", reason: "The command may write outside the active folder, or its write targets could not be verified." };
  }
  if ((effects.writes.length || deleting) && effects.filesystemOnly) return { permission: "allow" };
  return { permission: undefined };
}

export function filesystemPermissionDecision(
  call: ToolCall, mode: PermissionMode = DEFAULT_PERMISSION_MODE,
): FilesystemPermissionDecision {
  if (writeTools.has(call.name) || call.name === "fs.delete") return directPermission(call, mode);
  if (call.name !== "shell.exec" && call.name !== "terminal.start") return { permission: undefined };
  if (mode === "full-access") return { permission: "allow" };
  if (typeof call.args.command !== "string") return { permission: undefined };
  const cwd = shellWorkingDirectory(call);
  if (cwd === undefined) return { permission: "confirm", reason: "The command's working directory could not be verified." };
  return shellPermission(shellFilesystemEffects(call.args.command, cwd), mode);
}

export function filesystemPermission(
  call: ToolCall, mode: PermissionMode = DEFAULT_PERMISSION_MODE,
): FilesystemPermission {
  return filesystemPermissionDecision(call, mode).permission;
}

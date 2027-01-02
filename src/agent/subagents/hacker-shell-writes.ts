import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { permissionShellSyntax } from "../../safety/shell-permission-words.js";
import { commandIndex, commandName } from "../../safety/shell-command-words.js";
import { shellFilesystemEffects, type FilesystemTarget } from "../../safety/shell-filesystem-effects.js";
import type { ToolCall, ToolResult } from "../../types.js";
import { shellWrites } from "./write-boundary.js";

export interface ShardPaths {
  readonly targetDir: string;
  readonly runDir: string;
  readonly sharedDir: string;
}

export interface WriteAttempt {
  readonly absolute: string;
  readonly typed: string;
  readonly mkdir: boolean;
  readonly movedTo?: string;
}

const VARIABLE_NAME = "CLAI_(?:RUN|SHARED|TARGET)_DIR";
const POSIX_VARIABLES = [new RegExp(`\\$\\{(${VARIABLE_NAME})\\}`, "g"), new RegExp(`\\$(${VARIABLE_NAME})\\b`, "g")];
const WINDOWS_VARIABLES = [new RegExp(`%(${VARIABLE_NAME})%`, "gi")];
const MKDIR_GROUP = /^(.*?)\{([-\w]+(?:,[-\w]+)+)\}$/;
const BARE_NAME = `(?<![\\w$%{])${VARIABLE_NAME}\\b`;
const REBINDINGS = [
  new RegExp(`${BARE_NAME}\\+?=`, "i"),
  new RegExp(`\\bfor\\s+${BARE_NAME}`, "i"),
  new RegExp(`\\bprintf\\b[^;&|\\n]*\\s-v\\s*${BARE_NAME}`, "i"),
  new RegExp(`\\b(?:unset|read|mapfile|readarray|getopts|local)\\b[^;&|\\n]*${BARE_NAME}`, "i"),
];

const rebindsShardVariable = (command: unknown): boolean =>
  typeof command === "string" && REBINDINGS.some((pattern) => pattern.test(command));

export function hackerShellVariables({ runDir, sharedDir, targetDir }: ShardPaths): Readonly<Record<string, string>> {
  return { CLAI_RUN_DIR: runDir, CLAI_SHARED_DIR: sharedDir, CLAI_TARGET_DIR: targetDir };
}

function expandVariables(target: FilesystemTarget, paths: ShardPaths, windowsShell: boolean): FilesystemTarget {
  if (!target.dynamic) return target;
  const values = hackerShellVariables(paths);
  const patterns = windowsShell ? WINDOWS_VARIABLES : POSIX_VARIABLES;
  const path = patterns.reduce((text, pattern) => text.replace(pattern, (match, name: string) => values[name.toUpperCase()] ?? match), target.path);
  if (path === target.path) return target;
  return { ...target, path, dynamic: /[$`*?[]/.test(path) || (windowsShell && path.includes("%")) };
}

function enterable(path: string): boolean {
  if (statSync(path, { throwIfNoEntry: false })?.isDirectory() !== true) return false;
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function finalCwd(command: unknown, cwd: string, windowsShell: boolean): string | undefined {
  if (typeof command !== "string") return undefined;
  const next = shellFilesystemEffects(command, cwd, 0, { windowsShell }).finalCwd;
  return next === cwd || (next !== undefined && enterable(next)) ? next : undefined;
}

function nextTerminalCwd(text: unknown, current: string, windowsShell: boolean): string | undefined {
  if (typeof text !== "string") return current;
  const syntax = permissionShellSyntax(text, { windowsShell });
  if (syntax.cwdUncertain) return undefined;
  if (syntax.segments.length === 1) return finalCwd(text, current, windowsShell);
  const changesDir = syntax.segments.some(({ words }) => DIRECTORY_COMMANDS.has(commandName(words[commandIndex(words)])));
  return changesDir ? undefined : current;
}

const DIRECTORY_COMMANDS = new Set(["cd", "pushd", "popd"]);

export class TerminalCwds {
  private readonly cwds = new Map<string, string | undefined>();

  constructor(private readonly runDir: string, private readonly windowsShell: boolean) {}

  get(id: unknown): string | undefined {
    return typeof id === "string" ? this.cwds.get(id) : undefined;
  }

  record(call: ToolCall, result: ToolResult): void {
    if (!result.ok) return;
    const session = result.interactiveSession;
    if (call.name === "terminal.start" && session?.operation === "start") this.started(call, session.sessionId);
    else if (call.name === "terminal.send") this.sent(call);
  }

  private started(call: ToolCall, sessionId: string): void {
    const cwd = typeof call.args.cwd === "string" && call.args.cwd ? call.args.cwd : this.runDir;
    this.cwds.set(sessionId, finalCwd(call.args.command, cwd, this.windowsShell));
  }

  private sent(call: ToolCall): void {
    const id = call.args.id;
    if (typeof id !== "string" || !this.cwds.has(id)) return;
    const current = this.cwds.get(id);
    this.cwds.set(id, current === undefined ? undefined : nextTerminalCwd(call.args.text, current, this.windowsShell));
  }
}

function shellTargets(call: ToolCall, paths: ShardPaths, terminals: TerminalCwds, windowsShell: boolean) {
  if (call.name !== "terminal.send") {
    const cwd = typeof call.args.cwd === "string" && call.args.cwd ? call.args.cwd : paths.targetDir;
    return { targets: shellWrites(call, paths.targetDir, windowsShell), startCwd: cwd };
  }
  const cwd = terminals.get(call.args.id);
  if (cwd === undefined) return { targets: shellWrites(call, paths.runDir, windowsShell), startCwd: paths.runDir };
  return { targets: shellWrites({ name: "shell.exec", args: { command: call.args.text, cwd } }, cwd, windowsShell), startCwd: cwd };
}

function writeAttempt(target: FilesystemTarget, startCwd: string, typed: string): WriteAttempt {
  const cwd = target.cwd || startCwd;
  const absolute = target.homeExpansion ? join(homedir(), target.path.slice(2)) : resolve(cwd, target.path);
  const moved = !isAbsolute(target.path) && !target.homeExpansion && resolve(cwd) !== resolve(startCwd);
  return { absolute, typed, mkdir: target.mkdir === true, ...(moved ? { movedTo: cwd } : {}) };
}

export function shellWriteAttempts(call: ToolCall, paths: ShardPaths, terminals: TerminalCwds, windowsShell: boolean): WriteAttempt[] {
  const { targets, startCwd } = shellTargets(call, paths, terminals, windowsShell);
  const expandable = call.name === "shell.exec" && !rebindsShardVariable(call.args.command);
  return targets.flatMap((raw) => {
    const target = expandable ? expandVariables(raw, paths, windowsShell) : raw;
    const group = target.mkdir ? MKDIR_GROUP.exec(target.path) : null;
    if (target.dynamic || (!group && /[{}]/.test(target.path))) {
      throw new Error(`Write denied: unresolved destination ${target.path}. Use a literal absolute path outside the main project folder, or a literal path under ${paths.runDir} with a fixed cwd.`);
    }
    const expanded = group ? group[2]!.split(",").map((name) => group[1] + name) : [target.path];
    return expanded.map((path) => writeAttempt({ ...target, path }, startCwd, target === raw ? path : raw.path));
  });
}

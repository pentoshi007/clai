import { resolve } from "node:path";
import { readOnlyShellCommands } from "./patterns.js";
import {
  commandIndex,
  commandName,
  deleteCommands,
  delegatedCommandWords,
  embeddedCommandTexts,
  invokesDeleteCommand,
  wordsInvokeCommand,
} from "./shell-command-words.js";
import { inlineShellScript, MAX_SHELL_DEPTH, segmentScripts, shells } from "./shell-execution.js";
import { permissionShellSyntax, type PermissionSyntax, type PermissionWord } from "./shell-permission-words.js";

export interface FilesystemTarget {
  readonly path: string;
  readonly cwd: string;
  readonly dynamic: boolean;
  readonly homeExpansion?: boolean;
  readonly mkdir?: boolean;
  readonly moved?: boolean;
}

const IGNORABLE_DEVICES: ReadonlySet<string> = new Set([
  "/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty", "/dev/zero",
]);
const REDIRECT_OUTPUT_OPS: ReadonlySet<string> = new Set([">", ">>", ">|", ">&", "&>", "&>>"]);

export function isIgnorableRedirectPath(value: string): boolean {
  return /^\d+$/.test(value) || IGNORABLE_DEVICES.has(value) || /^\/dev\/fd\/\d+$/.test(value) || /^nul$/i.test(value);
}

export interface ShellFilesystemEffects {
  readonly deletes: FilesystemTarget[];
  readonly writes: FilesystemTarget[];
  uncertainDelete: boolean;
  uncertainWrite: boolean;
  uncertainCwd?: boolean;
  finalCwd?: string;
  filesystemOnly: boolean;
}

const writeCommands = new Set(["touch", "mkdir", "md", "cp", "copy", "mv", "move", "install", "tee", "truncate", "chmod", "chown", "chgrp"]);
const transferCommands = new Set(["cp", "copy", "mv", "move", "install"]);
const gitValueOptions = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env"]);
const gitRelocatingOptions = /^(?:-C|--git-dir|--work-tree)(?:=|$)/;
const gitNonDestructiveRemoval = /^(?:--cached|--dry-run|-[a-z]*n[a-z]*)$/;

function operands(words: readonly PermissionWord[]): PermissionWord[] {
  const values: PermissionWord[] = [];
  let optionsEnded = false;
  for (const word of words) {
    if (!optionsEnded && word.value === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && word.value.startsWith("-")) continue;
    values.push(word);
  }
  return values;
}

function target(word: PermissionWord, cwd: string, mkdir = false): FilesystemTarget {
  return {
    path: word.value, cwd, dynamic: word.dynamic,
    ...(word.homeExpansion ? { homeExpansion: true } : {}),
    ...(mkdir ? { mkdir: true } : {}),
  };
}

function mergeEffects(into: ShellFilesystemEffects, nested: ShellFilesystemEffects): void {
  into.deletes.push(...nested.deletes);
  into.writes.push(...nested.writes);
  into.uncertainDelete ||= nested.uncertainDelete;
  into.uncertainWrite ||= nested.uncertainWrite;
  if (nested.uncertainCwd) into.uncertainCwd = true;
  into.filesystemOnly &&= nested.filesystemOnly;
}

function targetDirectory(args: readonly PermissionWord[]): PermissionWord | undefined {
  for (const [index, word] of args.entries()) {
    if (word.value === "--") break;
    const short = /^-[abdfilnprsuvoxHLPRTZ]*t(.*)$/.exec(word.value);
    const flag = word.value.split("=", 1)[0]!;
    if (!short && !(flag.startsWith("--t") && "--target-directory".startsWith(flag))) continue;
    const inline = short ? short[1] : word.value.slice(flag.length + 1);
    return inline ? { ...word, value: inline } : args[index + 1];
  }
  return undefined;
}

function collectTransfers(command: string, args: readonly PermissionWord[], cwd: string, effects: ShellFilesystemEffects): void {
  const files = operands(args);
  const directory = targetDirectory(args);
  const destination = directory ?? files.at(-1);
  if (destination) effects.writes.push(target(destination, cwd));
  effects.uncertainWrite ||= !destination || args.some(word => word.dynamic);
  if (command !== "mv" && command !== "move") return;
  const sources = files.filter(file => file !== destination);
  effects.deletes.push(...sources.map(file => ({ ...target(file, cwd), moved: true })));
  effects.uncertainDelete ||= !sources.length || args.some(word => word.dynamic);
}

const ownershipCommands = new Set(["chmod", "chown", "chgrp"]);

function collectWriteTargets(command: string, args: readonly PermissionWord[], cwd: string, effects: ShellFilesystemEffects): void {
  const directoryInstall = command === "install" && args.some(({ value }) => /^-[a-z]*d|^--directory$/.test(value));
  if (transferCommands.has(command) && !directoryInstall) return collectTransfers(command, args, cwd, effects);
  const files = operands(args);
  const destinations = ownershipCommands.has(command) ? files.slice(1) : files;
  const isMkdir = command === "mkdir" || command === "md" || directoryInstall;
  effects.writes.push(...destinations.map((word) => target(word, cwd, isMkdir)));
  effects.uncertainWrite ||= destinations.length === 0 || args.some(({ dynamic, value }) => dynamic || /^-t|^--(?:target-directory|reference|size)(?:=|$)/.test(value));
}

export function gitSubcommandIndex(args: readonly PermissionWord[]): number {
  let index = 0;
  while (index < args.length && args[index]!.value.startsWith("-")) {
    index += gitValueOptions.has(args[index]!.value) ? 2 : 1;
  }
  return index < args.length ? index : -1;
}

function recordGitRemoval(args: readonly PermissionWord[], cwd: string, effects: ShellFilesystemEffects): boolean {
  const subcommand = gitSubcommandIndex(args);
  if (subcommand < 0 || args[subcommand]!.value !== "rm") return false;
  const removalArgs = args.slice(subcommand + 1);
  if (removalArgs.some(({ value }) => gitNonDestructiveRemoval.test(value))) return true;
  recordDeletion("rm", args.slice(0, subcommand), removalArgs, cwd, effects);
  effects.uncertainDelete ||= args.slice(0, subcommand).some(({ value }) => gitRelocatingOptions.test(value));
  return true;
}

function recordDeletion(
  command: string, head: readonly PermissionWord[], args: readonly PermissionWord[], cwd: string, effects: ShellFilesystemEffects,
): void {
  const files = operands(args);
  effects.deletes.push(...files.map((word) => target(word, cwd)));
  effects.uncertainDelete ||= head.some(({ dynamic }) => dynamic) || files.length === 0 || args.some(({ dynamic }) => dynamic)
    || (command === "rmdir" && args.some(({ value }) => /^-[a-z]*p|^--parents$/.test(value)));
}

function recordFindDeletion(args: readonly PermissionWord[], delegatedDeletion: boolean, cwd: string, effects: ShellFilesystemEffects): boolean {
  if (!delegatedDeletion && !args.some(({ value }) => value === "-delete")) return false;
  const roots = args.slice(0, args.findIndex(({ value }) => value.startsWith("-")));
  effects.deletes.push(...roots.map((word) => target(word, cwd)));
  effects.uncertainDelete ||= roots.length === 0 || args.some(({ value }) => /^(?:-L|-exec|-execdir|-ok|-okdir)$/.test(value));
  return true;
}

function recordShellScript(command: string, args: readonly PermissionWord[], cwd: string, effects: ShellFilesystemEffects, depth: number): void {
  const windowsShell = command === "cmd";
  const script = inlineShellScript(command, args, windowsShell);
  if (script === undefined || depth >= MAX_SHELL_DEPTH) {
    effects.filesystemOnly = false;
    effects.uncertainDelete = true;
    return;
  }
  const nested = shellFilesystemEffects(script, cwd, depth + 1, { windowsShell });
  mergeEffects(effects, nested);
  if (args.some(word => word.dynamic)) {
    effects.filesystemOnly = false;
    effects.uncertainDelete = true;
  }
  if (args.at(-1)?.value !== script) effects.uncertainDelete ||= nested.deletes.length > 0;
}

function recordDirectMutation(words: readonly PermissionWord[], head: number, cwd: string, effects: ShellFilesystemEffects): boolean {
  const command = commandName(words[head]);
  const args = words.slice(head + 1);
  if (deleteCommands.has(command)) {
    recordDeletion(command, words.slice(head, head + 1), args, cwd, effects);
    return true;
  }
  if (command === "git") return recordGitRemoval(args, cwd, effects);
  if (writeCommands.has(command)) {
    collectWriteTargets(command, args, cwd, effects);
    return true;
  }
  if (command !== "sed" || !args.some(({ value }) => /^-i|^--in-place/.test(value))) return false;
  const files = operands(args);
  effects.writes.push(...files.slice(1).map((word) => target(word, cwd)));
  effects.uncertainWrite ||= files.length < 2;
  return true;
}

function analyzeDelegation(
  command: string, args: readonly PermissionWord[], cwd: string, effects: ShellFilesystemEffects, depth: number, windowsShell: boolean,
): boolean {
  const delegated = delegatedCommandWords(command, args);
  const deleting = delegated.some(nested => wordsInvokeCommand(nested, deleteCommands));
  if (command === "xargs" && deleting) {
    effects.uncertainDelete = true;
    return true;
  }
  if (command === "find" && recordFindDeletion(args, deleting, cwd, effects)) return true;
  effects.uncertainWrite ||= delegated.some(nested => wordsInvokeCommand(nested, writeCommands));
  if (depth < MAX_SHELL_DEPTH && command !== "find") {
    delegated.forEach(nested => analyzeSegment(nested, cwd, effects, depth + 1, windowsShell));
  }
  return false;
}

function analyzeSegment(
  words: readonly PermissionWord[], cwd: string, effects: ShellFilesystemEffects, depth: number, windowsShell: boolean,
): void {
  const head = commandIndex(words);
  if (recordDirectMutation(words, head, cwd, effects)) return;
  const command = commandName(words[head]);
  const args = words.slice(head + 1);
  if (shells.has(command) || (windowsShell && command === "cmd")) return recordShellScript(command, args, cwd, effects, depth);
  if (analyzeDelegation(command, args, cwd, effects, depth, windowsShell)) return;
  effects.uncertainDelete ||= Boolean(words[head]?.dynamic) || ["eval", "source", "."].includes(command);
  effects.uncertainDelete ||= words.some(({ value, dynamic }) => dynamic && invokesDeleteCommand(value));
  effects.uncertainDelete ||= embeddedCommandTexts(command, args).some(invokesDeleteCommand);
  effects.filesystemOnly &&= ["echo", "printf", "true"].includes(command) || readOnlyShellCommands.has(command);
}

interface SegmentWalk {
  readonly syntax: PermissionSyntax;
  readonly effects: ShellFilesystemEffects;
  readonly depth: number;
  readonly windowsShell: boolean;
  cwd: string;
  uncertainCwd: boolean;
}

const REDIRECT_INPUT_OPS: ReadonlySet<string> = new Set(["<", "<&", "<<", "<<-", "<<<"]);
const directoryCommands = new Set(["cd", "pushd", "popd"]);
const environmentChange = /\b(?:env\s+[^;|]*(?:--(?:chdir|split-string)(?:=|\s)|-[A-Za-z]*[CS])|sudo\s+[^;|]*(?:--(?:chdir|chroot)(?:=|\s)|-[A-Za-z]*[DR]))/;

function recordRedirect(operator: PermissionWord, destination: PermissionWord | undefined, cwd: string, effects: ShellFilesystemEffects): void {
  if (!destination) {
    effects.uncertainWrite = true;
    return;
  }
  const duplicatesDescriptor = /^\d+$/.test(destination.value);
  const writesFile = duplicatesDescriptor ? operator.value !== ">&" : !isIgnorableRedirectPath(destination.value);
  if (writesFile) effects.writes.push(target(destination, cwd));
}

function commandWords(words: readonly PermissionWord[], cwd: string, effects: ShellFilesystemEffects): PermissionWord[] {
  const kept: PermissionWord[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (word.operator && REDIRECT_OUTPUT_OPS.has(word.value)) recordRedirect(word, words[++i], cwd, effects);
    else if (word.operator && REDIRECT_INPUT_OPS.has(word.value)) i++;
    else kept.push(word);
  }
  return kept;
}

function literalCd(words: readonly PermissionWord[], head: number): PermissionWord | undefined {
  const directory = words[head + 1];
  if (commandName(words[head]) !== "cd" || !directory || words.length !== head + 2) return undefined;
  const literal = !directory.dynamic && !directory.braceExpansion && !directory.homeExpansion && !directory.value.startsWith("-");
  return literal ? directory : undefined;
}

function standaloneSegment(syntax: PermissionSyntax, index: number): boolean {
  return syntax.successChain && !syntax.segments[index]!.piped && !syntax.segments[index + 1]?.piped;
}

function followDirectory(walk: SegmentWalk, index: number, words: readonly PermissionWord[], head: number): void {
  const directory = literalCd(words, head);
  if (directory && standaloneSegment(walk.syntax, index)) walk.cwd = resolve(walk.cwd, directory.value);
  else walk.uncertainCwd = true;
}

function recordEval(walk: SegmentWalk, args: readonly PermissionWord[]): void {
  walk.effects.uncertainDelete = true;
  walk.effects.filesystemOnly = false;
  if (walk.depth >= MAX_SHELL_DEPTH || args.some(word => word.dynamic)) {
    walk.uncertainCwd = true;
    return;
  }
  const script = inlineShellScript("eval", args, false)!;
  const nested = shellFilesystemEffects(script, walk.cwd, walk.depth + 1, { windowsShell: false });
  mergeEffects(walk.effects, nested);
  walk.uncertainCwd ||= nested.finalCwd !== walk.cwd;
}

function walkSegment(walk: SegmentWalk, index: number): void {
  const segment = walk.syntax.segments[index]!;
  const words = commandWords(segment.words, walk.cwd, walk.effects);
  const head = commandIndex(words);
  const base = commandName(words[head]);
  if (walk.depth < MAX_SHELL_DEPTH) {
    for (const script of segmentScripts(walk.syntax.segments, index, base === "ssh")) {
      mergeEffects(walk.effects, shellFilesystemEffects(script, walk.cwd, walk.depth + 1, { windowsShell: false }));
    }
  }
  if (base === "eval" && !walk.windowsShell) return recordEval(walk, words.slice(head + 1));
  if (directoryCommands.has(base)) return followDirectory(walk, index, words, head);
  analyzeSegment(words, walk.cwd, walk.effects, walk.depth, walk.windowsShell);
  if (segment.piped && shells.has(base)) walk.effects.uncertainDelete = true;
}

function changesEnvironment(syntax: PermissionSyntax): boolean {
  return syntax.segments.some(({ words }) => {
    const head = commandIndex(words);
    if (["source", ".", "function"].includes(words[head]?.value ?? "")) return true;
    const prefix = words.slice(0, head);
    if (prefix.some(word => /^CDPATH=/.test(word.value))) return true;
    return environmentChange.test(prefix.map(word => word.value).join(" "));
  });
}

function markUncertain(command: string, effects: ShellFilesystemEffects): void {
  effects.uncertainDelete ||= effects.deletes.length > 0 || invokesDeleteCommand(command);
  effects.uncertainWrite ||= effects.writes.length > 0;
  effects.filesystemOnly = false;
}

export function shellFilesystemEffects(
  command: string, cwd: string, depth = 0, options: { readonly windowsShell?: boolean | undefined } = {},
): ShellFilesystemEffects {
  const windowsShell = options.windowsShell ?? process.platform === "win32";
  const effects: ShellFilesystemEffects = { deletes: [], writes: [], uncertainDelete: false, uncertainWrite: false, filesystemOnly: true };
  const syntax = permissionShellSyntax(command, { windowsShell });
  const walk: SegmentWalk = { syntax, effects, depth, windowsShell, cwd, uncertainCwd: false };
  syntax.segments.forEach((_, index) => walkSegment(walk, index));
  const environment = changesEnvironment(syntax);
  const uncertainCwd = syntax.cwdUncertain || walk.uncertainCwd || environment;
  if (uncertainCwd) effects.uncertainCwd = true;
  else effects.finalCwd = walk.cwd;
  if (syntax.uncertain || uncertainCwd) markUncertain(command, effects);
  return effects;
}

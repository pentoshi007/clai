import { commandIndex, commandName, delegatedCommandWords } from "./shell-command-words.js";
import { permissionShellSyntax, type PermissionSegment, type PermissionWord } from "./shell-permission-words.js";

export const MAX_SHELL_DEPTH = 32;
export const shells: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash"]);
const powershells = new Set(["powershell", "pwsh"]);
const shellValueOptions = new Set(["-o", "-O", "+o", "+O", "--rcfile", "--init-file"]);

function posixOptions(args: readonly PermissionWord[]) {
  let index = 0;
  let flags = "";
  while (index < args.length) {
    const flag = args[index]!.value;
    if (!/^[-+]/.test(flag)) break;
    index++;
    if (/^--?$/.test(flag)) break;
    if (shellValueOptions.has(flag)) {
      if (flag === "-o" && args[index]?.value === "noexec") return;
      index++;
      continue;
    }
    if (/^--(?:help|version)$/.test(flag)) return;
    flags += /^-([a-zA-Z]+)$/.exec(flag)?.[1] ?? "";
  }
  return { flags, operand: args[index] };
}

function posixSource(args: readonly PermissionWord[]): PermissionWord | "stdin" | undefined {
  const options = posixOptions(args);
  if (!options || options.flags.includes("n")) return;
  if (options.flags.includes("c")) return options.operand;
  return options.flags.includes("s") || !options.operand ? "stdin" : undefined;
}

function withoutRedirects(words: readonly PermissionWord[]): PermissionWord[] {
  const kept: PermissionWord[] = [];
  for (let i = 0; i < words.length; i++) {
    if (words[i]!.operator) i++;
    else kept.push(words[i]!);
  }
  return kept;
}

function powerShellCommand(args: readonly PermissionWord[]): string | undefined {
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]!.value;
    if (!flag.startsWith("-") || /^-(?:file|f|encodedcommand|enc)$/i.test(flag)) return;
    if (/^-(?:command|c)$/i.test(flag)) return args.slice(index + 1).map(word => word.value).join(" ");
    if (/^-(?:executionpolicy|ep|inputformat|outputformat|workingdirectory|wd|windowstyle|configurationname)$/i.test(flag)) index++;
  }
  return;
}

export function inlineShellScript(name: string, args: readonly PermissionWord[], windowsShell: boolean): string | undefined {
  if (name === "eval" && !windowsShell) return args.map(word => word.value).join(" ");
  if (shells.has(name)) {
    const source = posixSource(args);
    return source === "stdin" ? undefined : source?.value;
  }
  if (powershells.has(name)) return powerShellCommand(args);
  if (!windowsShell || name !== "cmd") return;
  const flag = args.findIndex(word => /^\/[ck]$/i.test(word.value));
  if (flag >= 0) return args.slice(flag + 1).map(word => word.value).join(" ");
  return;
}

function readsScript(segment: PermissionSegment): boolean {
  const words = withoutRedirects(segment.words);
  const head = commandIndex(words);
  return shells.has(commandName(words[head])) && posixSource(words.slice(head + 1)) === "stdin";
}

function scriptInput(segment: PermissionSegment): string | undefined {
  const { words } = segment;
  for (let i = words.length - 1; i >= 0; i--) {
    const word = words[i]!;
    if (!word.operator || !word.value.startsWith("<")) continue;
    if (word.value === "<<<") return words[i + 1]?.value;
    return word.value.startsWith("<<") ? segment.heredoc : undefined;
  }
  return;
}

export function segmentScripts(segments: readonly PermissionSegment[], index: number, remote = false): string[] {
  const segment = segments[index]!;
  const commands = [...segment.substitutions, ...segment.heredocSubstitutions ?? []];
  const input = scriptInput(segment);
  if (input === undefined) return commands;
  const next = segments[index + 1];
  if (remote || readsScript(segment) || (next?.piped && readsScript(next))) commands.push(input);
  return commands;
}

export function shellActionText(command: string): string {
  if (!command.includes("<<") || process.platform === "win32") return command;
  const { segments } = permissionShellSyntax(command);
  const parts: string[] = [];
  let start = 0;
  for (const [index, segment] of segments.entries()) {
    const { heredocRange, heredocSubstitutions } = segment;
    if (!heredocRange || segments[index + 1]?.piped) continue;
    const words = withoutRedirects(segment.words);
    if (commandName(words[commandIndex(words)]) !== "cat") continue;
    parts.push(command.slice(start, heredocRange.start), ...heredocSubstitutions ?? []);
    start = heredocRange.end;
  }
  return parts.length ? [...parts, command.slice(start)].join("\n") : command;
}

export type CommandCheck = (name: string, args: readonly PermissionWord[]) => string | undefined;
type Bindings = Map<string, readonly PermissionWord[]>;

function bindVariables(words: readonly PermissionWord[], bindings: Bindings): void {
  if (words[0]?.value === "for" && words[2]?.value === "in") {
    bindings.set(words[1]!.value, words.slice(3).filter(word => !word.dynamic));
    return;
  }
  if (words[0]?.value === "unset") {
    for (const word of words.slice(1)) bindings.delete(word.value);
    return;
  }
  if (!words.every(word => /^[a-zA-Z_]\w*=/.test(word.value))) return;
  for (const word of words) {
    const split = word.value.indexOf("=");
    const key = word.value.slice(0, split);
    if (word.dynamic) bindings.delete(key);
    else bindings.set(key, [{ value: word.value.slice(split + 1), dynamic: false }]);
  }
}

function commandHeads(head: PermissionWord, bindings: Bindings): readonly PermissionWord[] {
  if (!head.dynamic) return [head];
  const variable = /^\$(?:\{(\w+)\}|(\w+))$/.exec(head.value);
  if (!variable) return [head];
  return bindings.get(variable[1] ?? variable[2]!) ?? [];
}

function wordsVerdict(words: readonly PermissionWord[], check: CommandCheck, windowsShell: boolean, depth: number, bindings: Bindings): string | undefined {
  const index = commandIndex(words);
  const head = words[index];
  if (!head) return;
  const args = words.slice(index + 1);
  for (const candidate of commandHeads(head, bindings)) {
    const name = commandName(candidate).replace(/\.cmd$/, "");
    const verdict = check(name, args);
    if (verdict !== undefined || depth >= MAX_SHELL_DEPTH) return verdict;
    for (const nested of delegatedCommandWords(name, args)) {
      const result = wordsVerdict(nested, check, windowsShell, depth + 1, bindings);
      if (result !== undefined) return result;
    }
    const script = inlineShellScript(name, args, windowsShell);
    if (!script) continue;
    const result = commandVerdict(script, check, name === "cmd", depth + 1);
    if (result !== undefined) return result;
  }
  return;
}

export function commandVerdict(command: string, check: CommandCheck, windowsShell: boolean, depth = 0): string | undefined {
  const { segments } = permissionShellSyntax(command, { windowsShell });
  const bindings: Bindings = new Map();
  for (const [index, segment] of segments.entries()) {
    const words = withoutRedirects(segment.words);
    const verdict = wordsVerdict(words, check, windowsShell, depth, bindings);
    if (verdict !== undefined) return verdict;
    bindVariables(words, bindings);
    if (depth >= MAX_SHELL_DEPTH) continue;
    for (const script of segmentScripts(segments, index)) {
      const result = commandVerdict(script, check, false, depth + 1);
      if (result !== undefined) return result;
    }
  }
  return;
}

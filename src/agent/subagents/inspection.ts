import { isLocalInventory } from "../../safety/local-inventory.js";
import { permissionShellSyntax, type PermissionWord } from "../../safety/shell-permission-words.js";
import { isReadOnlyInspection } from "../../tools/read-only-shell.js";
import type { ToolCall } from "../../types.js";

const GIT_READS = new Set([
  "status", "diff", "show", "log", "ls-files", "ls-tree", "grep", "rev-parse", "describe", "blame", "shortlog", "rev-list",
  "merge-base", "cat-file", "for-each-ref", "show-ref", "check-ignore",
]);
const GIT_EFFECTS = ["--output", "--ext-diff", "--textconv", "--open-files-in-pager", "--paginate", "--exec", "--filters", "--recurse-submodules"];
const GIT_COMMIT_FILTERS = /^--(?:contains|no-contains|merged|no-merged|points-at)$/;
const BRANCH_LIST_FLAGS = /^(?:-[arlvi]|-vv|--(?:all|remotes|list|verbose|show-current|ignore-case|omit-empty|no-color|no-column|no-abbrev)|--(?:color|column)(?:=.+)?|--(?:sort|format|abbrev)=.+|--(?:contains|no-contains|merged|no-merged|points-at)=.+)$/;
const TAG_LIST_FLAGS = /^(?:-[li]|-n\d*|--(?:list|ignore-case|omit-empty|no-color|no-column)|--(?:color|column)(?:=.+)?|--(?:sort|format)=.+|--(?:contains|no-contains|merged|no-merged|points-at)=.+)$/;
const CONFIG_READS = /^(?:--get|--get-all|--get-regexp|--list|-l)$/;
const CONFIG_OPTIONS = /^(?:--(?:global|local|system|worktree|show-origin|show-scope|name-only|null|includes|no-includes)|-z|--(?:type|file|blob)=.+)$/;

const GLOB_COMMANDS = new Set(["rg", "grep", "ls", "cat", "head", "tail", "wc", "stat", "file"]);
const WINDOWS_GLOB_COMMANDS = new Set([...GLOB_COMMANDS, "findstr", "type", "dir"]);
const WINDOWS_READS = new Set(["findstr", "type"]);
const POSIX_QUIET_REDIRECTS = /\s(?:[12]>&[12]|[12&]?>\s*\/dev\/null)(?=\s|$)/g;
const WINDOWS_QUIET_REDIRECTS = /\s(?:[12]>&[12]|[12]?>\s*nul)(?=\s|$)/gi;
const BRACE_GROUP = /\{([\w.@+/:=%,-]*)\}/y;
const BRACE_PLACEHOLDER = /\uE000(\d+)\uE001/;
const MAX_BRACE_WORDS = 256;
const GLOB_CHARS = /[*?[]/;
const SUBSTITUTION = /\$\(|`|\$\{(?![A-Za-z_]\w*\})/;
const WORD_BOUNDARY = /[\s|;&(]/;

function gitEffect(subcommand: string, arg: string): boolean {
  if (subcommand === "grep" && /^-[^-]*O/.test(arg)) return true;
  if (!arg.startsWith("--") || arg === "--") return false;
  const flag = arg.split("=", 1)[0]!;
  return GIT_EFFECTS.some(option => option.startsWith(flag));
}

function refListing(args: readonly string[], flags: RegExp): boolean {
  const patterns = args.includes("-l") || args.includes("--list");
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (GIT_COMMIT_FILTERS.test(arg)) index++;
    else if (arg.startsWith("-") ? !flags.test(arg) : !patterns) return false;
  }
  return true;
}

function readsConfig(args: readonly string[]): boolean {
  if (args[0] === "get" || args[0] === "list") return true;
  const flags = args.filter(arg => arg.startsWith("-"));
  return flags.some(arg => CONFIG_READS.test(arg)) && flags.every(arg => CONFIG_READS.test(arg) || CONFIG_OPTIONS.test(arg));
}

function readsStash(args: readonly string[]): boolean {
  const [action] = args;
  return (action === "list" || action === "show") && !args.some((arg) => gitEffect("stash", arg));
}

function listsGitState(subcommand: string, args: readonly string[]): boolean | undefined {
  switch (subcommand) {
    case "branch": return refListing(args, BRANCH_LIST_FLAGS);
    case "tag": return refListing(args, TAG_LIST_FLAGS);
    case "remote": return args.length === 0 || (args.length === 1 && args[0] === "-v");
    case "config": return readsConfig(args);
    case "stash": return readsStash(args);
    case "worktree": return args[0] === "list";
    default: return undefined;
  }
}

function gitInspection(words: readonly string[]): boolean {
  const start = words.findIndex(word => word !== "--no-pager" && word !== "--no-optional-locks");
  const [subcommand = "", ...args] = words.slice(start);
  const listing = listsGitState(subcommand, args);
  if (listing !== undefined) return listing;
  return GIT_READS.has(subcommand) && !args.some(arg => gitEffect(subcommand, arg));
}

interface BraceGroup {
  readonly raw: string;
  readonly alternatives: readonly string[];
}

interface BraceText {
  readonly text: string;
  readonly groups: readonly BraceGroup[];
}

function braceGroupAt(command: string, index: number, windowsShell: boolean): BraceGroup | undefined {
  BRACE_GROUP.lastIndex = index;
  const match = BRACE_GROUP.exec(command);
  if (!match) return undefined;
  const [raw, content = ""] = match;
  const expands = !windowsShell && content.includes(",") && command[index - 1] !== "$";
  if (expands) return { raw, alternatives: content.split(",") };
  return content.includes("..") ? undefined : { raw, alternatives: [raw] };
}

function markBraceGroups(command: string, windowsShell: boolean): BraceText {
  const tokens = windowsShell ? /"[^"]*"?|\^[\s\S]?|[^"^{]+|\{/gy : /'[^']*'?|"(?:\\[\s\S]|[^"\\])*"?|\\[\s\S]?|[^'"\\{]+|\{/gy;
  const groups: BraceGroup[] = [];
  let text = "";
  let words = 1;
  for (let match = tokens.exec(command); match; match = tokens.exec(command)) {
    const group = match[0] === "{" ? braceGroupAt(command, match.index, windowsShell) : undefined;
    words *= group?.alternatives.length ?? 1;
    if (!group || words > MAX_BRACE_WORDS) {
      text += match[0];
      continue;
    }
    text += `\uE000${groups.length}\uE001`;
    groups.push(group);
    tokens.lastIndex = match.index + group.raw.length;
  }
  return { text, groups };
}

function expandBraces(word: PermissionWord, groups: readonly BraceGroup[]): PermissionWord[] {
  const match = BRACE_PLACEHOLDER.exec(word.value);
  if (!match) return [word];
  const before = word.value.slice(0, match.index);
  const after = word.value.slice(match.index + match[0].length);
  return groups[Number(match[1])]!.alternatives.flatMap(alternative => expandBraces({ ...word, value: before + alternative + after }, groups));
}

function foreground(call: ToolCall): boolean {
  return call.name === "shell.exec" && call.args.background !== "always" && call.args.responder !== true;
}

function backgrounds(command: string): boolean {
  const unquoted = command.replace(/'(?:[^']*)'|"(?:\\.|[^"\\])*"/g, "");
  return /(?:^|[^&])&(?:[^&]|$)/.test(unquoted);
}

function workerSegments(command: string, windowsShell: boolean): (readonly PermissionWord[])[] {
  const analysis = command
    .replace(/(\s--(?:include|exclude|glob|iglob)=)\*\.(?=[\w.-]+(?:\s|$))/g, "$1_.")
    .replace(windowsShell ? WINDOWS_QUIET_REDIRECTS : POSIX_QUIET_REDIRECTS, " ");
  if (backgrounds(analysis)) return [];
  const braces = markBraceGroups(analysis, windowsShell);
  const { segments, uncertain } = permissionShellSyntax(braces.text, { windowsShell });
  if (uncertain || segments.some(({ words }) => words.some(word => word.operator))) return [];
  return segments.map(({ words }) => words.flatMap(word => expandBraces(word, braces.groups)));
}

function inspects(name: string, args: readonly string[], windowsShell: boolean): boolean {
  if (name === "git") return gitInspection(args);
  if (name === "cd") return args.length === 1;
  if (name === "echo") return true;
  if (windowsShell && WINDOWS_READS.has(name)) return true;
  return isReadOnlyInspection(name, [...args]);
}

const DYNAMIC_OPTION_COMMANDS = new Set(["find", "git", "sed", "sort", "uniq"]);

function allowedArgument(word: PermissionWord, name: string, windowsShell: boolean): boolean {
  if (!word.dynamic) return true;
  if (SUBSTITUTION.test(word.value)) return false;
  if (DYNAMIC_OPTION_COMMANDS.has(name) || word.value.startsWith("-")) return false;
  return !GLOB_CHARS.test(word.value) || (windowsShell ? WINDOWS_GLOB_COMMANDS : GLOB_COMMANDS).has(name);
}

function segmentInspects(words: readonly PermissionWord[], windowsShell: boolean): boolean {
  const [command, ...args] = words;
  if (!command || command.dynamic) return false;
  const name = command.value.toLowerCase().replace(/\.exe$/, "");
  if (!args.every(word => allowedArgument(word, name, windowsShell))) return false;
  return inspects(name, args.map(word => word.value), windowsShell);
}

function rewriteCwdGlobs(command: string): string {
  const tokens = /'[^']*'?|"(?:\\[\s\S]|[^"\\])*"?|\\[\s\S]?|[^'"\\]/gy;
  let output = "";
  let wordStart = true;
  for (let match = tokens.exec(command); match; match = tokens.exec(command)) {
    const token = match[0];
    if (wordStart && (token === "*" || token === "?" || token === "[")) output += "./";
    output += token;
    wordStart = token.length === 1 && WORD_BOUNDARY.test(token);
  }
  return output;
}

function inventory(call: ToolCall, command: string): boolean {
  return foreground(call) && isLocalInventory(command);
}

export function workerInspectionCommand(call: ToolCall): string | undefined {
  if (typeof call.args.command !== "string" || !foreground(call)) return undefined;
  const command = call.args.command;
  if (inventory(call, command)) return command;
  const windowsShell = process.platform === "win32";
  const segments = workerSegments(command.trim(), windowsShell);
  if (!segments.length || !segments.every(words => segmentInspects(words, windowsShell))) return undefined;
  return windowsShell ? command : rewriteCwdGlobs(command);
}

export function isWorkerInspection(call: ToolCall): boolean {
  return workerInspectionCommand(call) !== undefined;
}

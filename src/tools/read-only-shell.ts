import type { ToolCall } from "../types.js";
import { permissionShellSyntax, type PermissionSegment } from "../safety/shell-permission-words.js";

const INSPECTION_COMMANDS = new Set([
  "rg", "grep", "egrep", "fgrep", "ls", "dir", "find", "locate",
  "which", "where", "whereis", "pwd", "cat", "head", "tail", "wc",
  "sort", "uniq", "cut", "tr", "stat", "file", "tree", "du", "df",
  "get-childitem", "get-command", "get-content", "select-string",
  "select-object", "sort-object", "measure-object",
]);

export function foregroundShellSegments(call: ToolCall): readonly PermissionSegment[] {
  if (call.name !== "shell.exec" || call.args.background === "always" || call.args.responder === true) return [];
  const command = typeof call.args.command === "string" ? call.args.command.trim() : "";
  const unquoted = command.replace(/'(?:[^']*)'|"(?:\\.|[^"\\])*"/g, "");
  if (/(?:^|[^&])&(?:[^&]|$)/.test(unquoted)) return [];
  const { segments, uncertain } = permissionShellSyntax(command);
  if (uncertain || segments.some(({ words }) => words.some(word => word.dynamic || word.operator))) return [];
  return segments;
}

function uniqHasOutputFile(args: string[], terminator: number): boolean {
  let operands = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (i === terminator) continue;
    const option = terminator < 0 || i < terminator;
    if (option && /^-(?:f|s|w)$|^--(?:skip-fields|skip-chars|check-chars)$/.test(arg)) {
      i++;
      continue;
    }
    if (option && arg.startsWith("-")) continue;
    if (++operands > 1) return true;
  }
  return false;
}

function hasInspectionSideEffects(name: string, args: string[]): boolean {
  const terminator = args.indexOf("--");
  const flags = terminator < 0 ? args : args.slice(0, terminator);
  if (name === "uniq") return uniqHasOutputFile(args, terminator);
  if (name === "rg") return flags.some(arg => /^--(?:pre|hostname-bin)(?:=|$)/.test(arg));
  if (name === "find") return args.some(arg => /^-(?:exec|execdir|ok|okdir|delete|fprint0?|fprintf|fls)$/.test(arg));
  if (name === "file") return flags.some(arg => /^-[^-]*C|^--compile(?:=|$)/.test(arg));
  if (name === "sort" && flags.some(arg => /^\/o/i.test(arg))) return true;
  if (name !== "sort" && name !== "tree") return false;
  return flags.some(arg => /^-[^-]*o|^--(?:output|compress-program)(?:=|$)/.test(arg));
}

function printsLineRange([flag, range, ...paths]: string[]): boolean {
  const ranges = range?.split(";") ?? [];
  return flag === "-n" && ranges.length > 0 && ranges.every(item => /^\d+(?:,\d+)?p$/.test(item))
    && paths.every(path => !path.startsWith("-"));
}

function searchesTrackedText(words: string[]): boolean {
  const index = words.findIndex(word => word !== "--no-pager" && word !== "--no-optional-locks");
  if (words[index] !== "grep" || index === words.length - 1) return false;
  return words.slice(index + 1).every(arg => !arg.startsWith("-") || arg === "--"
    || /^-[enFiIlw]+$/.test(arg) || /^--(?:line-number|fixed-strings|ignore-case|files-with-matches)$/.test(arg));
}

export function isReadOnlyInspection(name: string, args: string[]): boolean {
  if (name === "command") return args[0] === "-v" && args.length > 1;
  if (name === "sed") return printsLineRange(args);
  if (name === "git") return searchesTrackedText(args);
  if (name === "printf") return args[0] === "%s" || args[0] === "%s\\n";
  return INSPECTION_COMMANDS.has(name) && !hasInspectionSideEffects(name, args);
}

export function isReadOnlyShellCall(call: ToolCall): boolean {
  const segments = foregroundShellSegments(call);
  return segments.length > 0 && segments.every(({ words }) => {
    const name = words[0]!.value.toLowerCase().replace(/\.exe$/, "");
    return isReadOnlyInspection(name, words.slice(1).map(word => word.value));
  });
}

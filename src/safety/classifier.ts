import net from "node:net";
import type { ToolCall } from "../types.js";
import { networkScanTools } from "./patterns.js";
import { isLocalInventory } from "./local-inventory.js";
import { normalizeScopeTarget } from "../store/scope.js";
import { ClassifyOptions, RiskDecision, classifyInteractiveInput, classifyShellCommand } from "./shell-classification.js";
import { commandIndex, commandName, delegatedCommandWords } from "./shell-command-words.js";
import { heredocSubstitutions } from "./shell-filesystem-effects.js";
import { permissionShellSyntax, type PermissionSegment, type PermissionWord } from "./shell-permission-words.js";
import { stringArg } from "./tool-classification.js";
export { classifyToolCall } from "./tool-classification.js";
export { classifyInteractiveInput, classifyShellCommand };
export type { ClassifyOptions, InteractiveInputPolicyContext, RiskDecision } from "./shell-classification.js";

export function isPrivateIpv4(value: string): boolean {
  const candidate = value.split("/")[0] ?? value;
  if (net.isIP(candidate) === 0) return false;
  if (net.isIP(candidate) === 6) {
    const lower = candidate.toLowerCase();
    return (
      lower === "::1" ||
      lower.startsWith("fe80:") ||
      lower.startsWith("fc") ||
      lower.startsWith("fd")
    );
  }
  const parts = candidate.split(".").map((part) => Number(part));
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

const SCANNER_SET: ReadonlySet<string> = new Set(networkScanTools);
const SCANNER_WORD_RE = new RegExp(`(?:^|[\\s;&|])(?:${networkScanTools.join("|")})(?=[\\s;&|]|$)`, "i");
const VERSION_OR_HELP_ARG = /^(?:--version|-V|version|-h|--help)$/i;
const SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const POWERSHELLS: ReadonlySet<string> = new Set(["powershell", "pwsh"]);
const MAX_SCANNER_DEPTH = 4;

function withoutRedirects(words: readonly PermissionWord[]): PermissionWord[] {
  const kept: PermissionWord[] = [];
  for (let index = 0; index < words.length; index += 1) {
    if (words[index]!.operator) index += 1;
    else kept.push(words[index]!);
  }
  return kept;
}

function literalShellArg(args: readonly PermissionWord[], pattern: RegExp, joinRest: boolean): string | undefined {
  const flag = args.findIndex(({ value }) => pattern.test(value));
  if (flag < 0) return undefined;
  const slice = joinRest ? args.slice(flag + 1) : args.slice(flag + 1, flag + 2);
  return slice.length && !slice.some(({ dynamic }) => dynamic) ? slice.map(({ value }) => value).join(" ") : undefined;
}

function inlineShellScript(name: string, args: readonly PermissionWord[], windowsShell: boolean): string | undefined {
  if (SHELLS.has(name)) return literalShellArg(args, /^-[a-z]*c[a-z]*$/, false);
  if (POWERSHELLS.has(name)) return literalShellArg(args, /^-(?:command|c)$/i, true);
  if (windowsShell && name === "cmd") return literalShellArg(args, /^\/[ck]$/i, true);
  return undefined;
}

function isScannerHelpProbe(args: readonly PermissionWord[]): boolean {
  return args.length === 1 && VERSION_OR_HELP_ARG.test(args[0]!.value);
}

function wordRunsScanner(word: PermissionWord, root: string, windowsShell: boolean, depth: number): boolean {
  if (!word.dynamic || depth >= MAX_SCANNER_DEPTH) return false;
  return heredocSubstitutions(word.value).some((sub) => commandRunsScanner(sub, root, windowsShell, depth + 1));
}

function wordsRunScanner(words: readonly PermissionWord[], root: string, windowsShell: boolean, depth: number): boolean {
  const plain = withoutRedirects(words);
  if (plain.some((word) => wordRunsScanner(word, root, windowsShell, depth))) return true;
  const head = commandIndex(plain);
  const cmdWord = plain[head];
  if (!cmdWord) return false;
  const name = commandName(cmdWord).replace(/\.cmd$/, "");
  const args = plain.slice(head + 1);
  if (SCANNER_SET.has(name)) return !isScannerHelpProbe(args);
  if (cmdWord.dynamic) return SCANNER_WORD_RE.test(root);
  if (name === "eval") return args.some((word) => SCANNER_WORD_RE.test(word.value));
  if (depth >= MAX_SCANNER_DEPTH) return false;
  if (delegatedCommandWords(name, args).some((nested) => wordsRunScanner(nested, root, windowsShell, depth + 1))) return true;
  const script = inlineShellScript(name, args, windowsShell);
  return script !== undefined && commandRunsScanner(script, root, name === "cmd", depth + 1);
}

function heredocRunsInShell(segments: readonly PermissionSegment[], index: number): boolean {
  const isShell = (words: readonly PermissionWord[]): boolean => {
    const plain = withoutRedirects(words);
    return SHELLS.has(commandName(plain[commandIndex(plain)]));
  };
  const next = segments[index + 1];
  return isShell(segments[index]!.words) || (next !== undefined && next.piped && isShell(next.words));
}

function segmentHeredocRunsScanner(segments: readonly PermissionSegment[], index: number, root: string, windowsShell: boolean, depth: number): boolean {
  const { heredoc, heredocExpands } = segments[index]!;
  if (heredoc === undefined || depth >= MAX_SCANNER_DEPTH) return false;
  const bodies = heredocRunsInShell(segments, index) ? [heredoc] : heredocExpands ? heredocSubstitutions(heredoc) : [];
  return bodies.some((body) => commandRunsScanner(body, root, windowsShell, depth + 1));
}

function commandRunsScanner(command: string, root: string, windowsShell: boolean, depth: number): boolean {
  const { segments } = permissionShellSyntax(command, { windowsShell });
  return segments.some((segment, index) =>
    wordsRunScanner(segment.words, root, windowsShell, depth)
    || segmentHeredocRunsScanner(segments, index, root, windowsShell, depth));
}

export function commandContainsNetworkScanner(command: string): boolean {
  if (isLocalInventory(command)) return false;
  return commandRunsScanner(command, command, process.platform === "win32", 0);
}

const PRIVATE_TLD_RE =
  /\.(?:local|internal|lan|home|corp|intranet|test|localdomain)$/i;
const URL_HOSTNAME_RE = /\bhttps?:\/\/([^\/\s:?#]+)/gi;
const BARE_HOSTNAME_RE =
  /(?:^|[\s'"=(,])((?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63})\b/g;

function extractHostnameTokens(command: string): string[] {
  const tokens: string[] = [];
  let match: RegExpExecArray | null;
  URL_HOSTNAME_RE.lastIndex = 0;
  while ((match = URL_HOSTNAME_RE.exec(command)) !== null) {
    if (match[1]) tokens.push(match[1].replace(/\[|\]/g, "").split(":")[0]!);
  }
  BARE_HOSTNAME_RE.lastIndex = 0;
  while ((match = BARE_HOSTNAME_RE.exec(command)) !== null) {
    if (match[1]) tokens.push(match[1]);
  }
  return tokens;
}

const FILEY_TLDS = new Set([
  "txt",
  "log",
  "json",
  "yaml",
  "yml",
  "md",
  "html",
  "htm",
  "xml",
  "csv",
  "sh",
  "py",
  "rb",
  "rs",
  "go",
  "js",
  "ts",
  "tsx",
  "jsx",
  "css",
  "scss",
  "tar",
  "gz",
  "zip",
  "tgz",
  "pdf",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "svg",
  "exe",
  "dll",
  "so",
  "dylib",
  "ini",
  "conf",
  "lock",
  "toml",
  "env",
]);

function isPublicHostname(host: string): boolean {
  const lower = host.toLowerCase();
  if (!lower.includes(".")) return false;
  if (lower === "localhost" || lower === "localhost.localdomain") return false;
  if (PRIVATE_TLD_RE.test(lower)) return false;
  const tld = lower.split(".").pop() ?? "";
  if (FILEY_TLDS.has(tld)) return false;
  return /\.[a-z]{2,63}$/i.test(lower);
}

function containsPublicTarget(command: string): boolean {
  const ips = command.match(/\b(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?\b/g) ?? [];
  if (ips.some((ip) => !isPrivateIpv4(ip))) return true;
  return extractHostnameTokens(command).some((host) => isPublicHostname(host));
}

export function isPentestToolCall(call: ToolCall): boolean {
  if (
    call.name !== "shell.exec" &&
    call.name !== "terminal.start" &&
    call.name !== "terminal.send"
  ) {
    return false;
  }
  const command =
    call.name === "terminal.send"
      ? stringArg(call.args, "text") ?? ""
      : stringArg(call.args, "command") ?? "";
  return (
    commandContainsNetworkScanner(command) ||
    (call.name === "terminal.send" && containsPublicTarget(command))
  );
}

function extractScanTarget(
  command: string,
  includeFirstToken = false,
): string | undefined {
  const urlMatch = /\bhttps?:\/\/([^\/\s:?#]+)/i.exec(command);
  if (urlMatch?.[1]) {
    return urlMatch[1].replace(/[\[\]]/g, "").split(":")[0];
  }
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  const args = tokens
    .slice(includeFirstToken ? 0 : 1)
    .filter((token) => !token.startsWith("-"));
  for (let i = args.length - 1; i >= 0; i -= 1) {
    const arg = args[i]!;
    const hostPort = /^([^\[\]:]+|\[[^\]]+\]):\d{1,5}$/.exec(arg);
    const candidate = hostPort?.[1]?.replace(/^\[|\]$/g, "") ?? arg;
    if (
      /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(candidate) ||
      net.isIP(candidate) ||
      /^[0-9./]+$/.test(candidate)
    ) {
      return candidate;
    }
  }
  return undefined;
}

function isPublicTarget(target: string): boolean {
  const normalized = normalizeScopeTarget(target);
  if (!normalized) return false;
  const host = normalized.split("/")[0] ?? normalized;
  if (net.isIP(host)) return !isPrivateIpv4(normalized);
  if (host === "localhost" || PRIVATE_TLD_RE.test(host)) return false;
  return true;
}

export function scopeTargetForToolCall(call: ToolCall): string | undefined {
  if (
    call.name === "shell.exec" ||
    call.name === "terminal.start" ||
    call.name === "terminal.send"
  ) {
    const command =
      call.name === "terminal.send"
        ? stringArg(call.args, "text") ?? ""
        : stringArg(call.args, "command") ?? "";
    const targetsInteractiveHost = call.name === "terminal.send";
    if (
      (!commandContainsNetworkScanner(command) && !targetsInteractiveHost) ||
      !containsPublicTarget(command)
    ) {
      return undefined;
    }
    const target = extractScanTarget(command, call.name === "terminal.send");
    return target && isPublicTarget(target)
      ? normalizeScopeTarget(target)
      : undefined;
  }

  return undefined;
}

export function scopeHint(target: string | undefined): string {
  return target
    ? `Run \`/scope add ${target}\` or \`clai scope add --targets ${target}\` to authorize it.`
    : "Run `/scope add <target>` or `clai scope add --targets <target>` to authorize it.";
}


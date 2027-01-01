import { foregroundShellSegments, isReadOnlyInspection } from "../../tools/read-only-shell.js";
import type { ToolCall } from "../../types.js";
import { isLocalInventory } from "../../safety/local-inventory.js";

const GIT_READS = new Set(["status", "diff", "show", "log", "ls-files", "ls-tree", "grep", "rev-parse", "describe", "blame", "shortlog", "rev-list"]);
const GIT_EFFECTS = ["--output", "--ext-diff", "--textconv", "--open-files-in-pager", "--paginate", "--exec", "--filters", "--recurse-submodules"];

function gitEffect(subcommand: string, arg: string): boolean {
  if (subcommand === "grep" && /^-[^-]*O/.test(arg)) return true;
  if (!arg.startsWith("--") || arg === "--") return false;
  const flag = arg.split("=", 1)[0]!;
  return GIT_EFFECTS.some(option => option.startsWith(flag));
}

function gitInspection(words: string[]): boolean {
  const start = words.findIndex(word => word !== "--no-pager" && word !== "--no-optional-locks");
  const [subcommand, ...args] = words.slice(start);
  if (subcommand === "branch") return args.length === 1 && args[0] === "--show-current";
  if (subcommand === "remote") return args.length === 0 || (args.length === 1 && args[0] === "-v");
  if (subcommand === "tag") return args.every(arg => /^(?:-l|--list|--sort=[\w.:-]+)$/.test(arg));
  if (!subcommand || !GIT_READS.has(subcommand)) return false;
  return !args.some(arg => gitEffect(subcommand, arg));
}

function workerSegments(call: ToolCall) {
  if (typeof call.args.command !== "string") return [];
  const command = call.args.command
    .replace(/(\s--(?:include|exclude|glob|iglob)=)\*\.(?=[\w.-]+(?:\s|$))/g, "$1_.")
    .replace(/\s(?:[12])?>\s*\/dev\/null(?=\s|$)/g, " ");
  return foregroundShellSegments({ ...call, args: { ...call.args, command } });
}

function inventory(call: ToolCall): boolean {
  return call.name === "shell.exec" && call.args.background !== "always" && call.args.responder !== true
    && typeof call.args.command === "string" && isLocalInventory(call.args.command);
}

export function isWorkerInspection(call: ToolCall): boolean {
  if (inventory(call)) return true;
  const segments = workerSegments(call);
  return segments.length > 0 && segments.every(({ words }) => {
    const name = words[0]?.value.toLowerCase().replace(/\.exe$/, "");
    const args = words.slice(1).map(word => word.value);
    if (name === "git") return gitInspection(args);
    if (name === "cd") return args.length === 1;
    return Boolean(name && isReadOnlyInspection(name, args));
  });
}

export function checkWorktreeCommand(call: ToolCall): void {
  if (inventory(call)) return;
  const segments = workerSegments(call);
  if (!segments.length) throw new Error("Use a simple foreground check with quoted globs, no redirection or dynamic commands.");
  for (const { words } of segments) {
    const [head, ...args] = words.map(word => word.value);
    const name = head?.split(/[\\/]/).at(-1)?.toLowerCase().replace(/\.(?:exe|cmd)$/, "");
    if (name === "git" && !gitInspection(args)) throw new Error("Only read-only Git inspection is allowed in a worker checkout.");
    const action = args.find(arg => !arg.startsWith("-"));
    if (name && /^(npm|yarn|pnpm|bun|pip3?|cargo|gem|composer)$/.test(name) && /^(i|install|ci|add|remove|uninstall|upgrade|update|link|publish)$/.test(action ?? "")) {
      throw new Error("Do not change dependencies from a worker checkout. Report the required change to the parent.");
    }
  }
}

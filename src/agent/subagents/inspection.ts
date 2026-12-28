import { foregroundShellSegments, isReadOnlyInspection } from "../../tools/read-only-shell.js";
import type { ToolCall } from "../../types.js";

const GIT_READS = new Set(["status", "diff", "show", "log", "ls-files", "ls-tree", "grep", "rev-parse", "describe", "blame", "shortlog", "rev-list"]);
const GIT_EFFECT = /^--(?:output|ext-diff|textconv|open-files-in-pager|paginate|exec|filters|recurse-submodules)(?:=|$)/;

function gitInspection([subcommand, ...args]: string[]): boolean {
  if (subcommand === "tag") return args.every(arg => /^(?:-l|--list|--sort=[\w.:-]+)$/.test(arg));
  if (!subcommand || !GIT_READS.has(subcommand)) return false;
  return !args.some(arg => GIT_EFFECT.test(arg) || (subcommand === "grep" && /^-[^-]*O/.test(arg)));
}

export function isWorkerInspection(call: ToolCall): boolean {
  if (typeof call.args.command !== "string") return false;
  const command = call.args.command
    .replace(/(\s--(?:include|exclude|glob|iglob)=)\*\.(?=[\w.-]+(?:\s|$))/g, "$1_.")
    .replace(/\s(?:[12])?>\s*\/dev\/null(?=\s|$)/g, " ");
  const segments = foregroundShellSegments({ ...call, args: { ...call.args, command } });
  return segments.length > 0 && segments.every(({ words }) => {
    const name = words[0]?.value.toLowerCase().replace(/\.exe$/, "");
    const args = words.slice(1).map(word => word.value);
    if (name === "git") return gitInspection(args);
    if (name === "cd") return args.length === 1;
    return Boolean(name && isReadOnlyInspection(name, args));
  });
}

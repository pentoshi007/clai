import type { ToolCall, ToolDefinition } from "../../../types.js";
import type { BoundCall } from "../contracts.js";
import { PARALLEL_SAFE_TOOLS } from "../../../tools/registry.js";
import type { PermissionSegment } from "../../../safety/shell-permission-words.js";
import { foregroundShellSegments, isReadOnlyInspection } from "../../../tools/read-only-shell.js";

const SCHEDULABLE = new Set([
  "shell.exec", "http.fetch", "web.fetch", "web.search", "image.view", "image.ocr", "pdf.read",
  "fs.read", "fs.write", "fs.writeMany", "fs.edit", "fs.replaceLines", "fs.append", "fs.delete",
]);

export function withCallScheduling(definition: ToolDefinition): ToolDefinition {
  if (!SCHEDULABLE.has(definition.name)) return definition;
  const { parameters } = definition;
  const after = {
    type: "array", items: { type: "integer", minimum: 1 },
    ...(definition.name === "shell.exec" && {
      description: "Use [] to run independent foreground commands concurrently. List earlier 1-based call numbers only for required successes. Omit for shared resources.",
    }),
  };
  return { ...definition, parameters: { ...parameters, properties: { ...parameters.properties, after } } };
}

function prerequisiteNumbers(
  after: unknown, callNumber: number, slots?: readonly (ToolCall | undefined)[],
): BoundCall["prerequisites"] {
  if (!Array.isArray(after)) return "invalid";
  const numbers = new Set<number>();
  for (const position of after) {
    if (typeof position !== "number" || !Number.isInteger(position) || position < 1 || position >= callNumber) return "invalid";
    if (slots && !slots[position - 1]) return "invalid";
    numbers.add(position);
  }
  return [...numbers];
}

export function bindSchedule(bound: BoundCall, slots?: readonly (ToolCall | undefined)[]): BoundCall {
  const { name, args } = bound.call;
  if (!SCHEDULABLE.has(name) || !Object.hasOwn(args, "after")) return bound;
  const { after, ...inputs } = args;
  const prerequisites = prerequisiteNumbers(after, bound.callNumber, slots);
  return { ...bound, call: { name, args: inputs }, prerequisites };
}

const SHORT_VERSION = new Set(["node", "npm", "pnpm", "yarn", "bun"]);
const LONG_VERSION = new Set([...SHORT_VERSION, "git", "python", "python3", "rustc", "cargo"]);
const SIMPLE_PROBES = new Set([
  "sleep", "echo", "printf", "true", "false", "test", "type", "whoami", "uname", "uptime", "id", "arch", "sw_vers",
  "basename", "dirname", "readlink", "realpath", "ps", "pgrep", "lscpu", "free", "jq", "comm", "sha256sum", "shasum",
  "start-sleep", "write-output", "get-date", "get-process", "test-path",
]);
const GIT_INSPECTIONS = new Set(["status", "log", "diff", "show", "ls-files", "ls-tree", "rev-parse", "describe", "blame", "shortlog"]);
const GIT_SIDE_EFFECT = /^(?:-[^-]*o|--(?:out|ext-diff|textconv|open-files-in-pager))/;
const SCRIPT_IO = /\b(?:require|import|__import__|open|exec|spawn|eval|Function|getBuiltinModule|binding|fetch|WebSocket|writeFileSync|writeFile|write_text|write_bytes|unlink|remove|rename)\b/;

function isVersionCheck(name: string, args: string[]): boolean {
  if (args.length !== 1) return false;
  if (args[0] === "-v") return SHORT_VERSION.has(name);
  return args[0] === "--version" && LONG_VERSION.has(name);
}

function isInlineProbe(name: string, args: string[]): boolean {
  if (args.length !== 2 || SCRIPT_IO.test(args[1]!)) return false;
  if (name === "node") return /^(?:-e|-p|--eval|--print)$/.test(args[0]!);
  return /^python[\d.]*$/.test(name) && args[0] === "-c";
}

function shareableSegment({ words }: PermissionSegment, explicit: boolean): boolean {
  const name = words[0]!.value.toLowerCase().replace(/\.exe$/, "");
  const args = words.slice(1).map(word => word.value);
  if (isReadOnlyInspection(name, args) || isVersionCheck(name, args)) return true;
  if (!explicit) return false;
  if (name === "git") return GIT_INSPECTIONS.has(args[0] ?? "") && !args.some(arg => GIT_SIDE_EFFECT.test(arg));
  if (name === "curl") return args.every(arg => /^(?:-[sSfILk]+$|https?:\/\/)/.test(arg));
  return SIMPLE_PROBES.has(name) || isInlineProbe(name, args);
}

function canShareShell(call: ToolCall, binding: BoundCall | undefined): boolean {
  const segments = foregroundShellSegments(call);
  const explicit = Array.isArray(binding?.prerequisites);
  return segments.length > 0 && segments.every(segment => shareableSegment(segment, explicit));
}

export function canShareBatch(call: ToolCall, binding: BoundCall | undefined): boolean {
  if (call.name === "shell.exec") return canShareShell(call, binding);
  if (call.name === "http.fetch") return /^(GET|HEAD)$/i.test(String(call.args.method ?? "GET"));
  return PARALLEL_SAFE_TOOLS.has(call.name);
}

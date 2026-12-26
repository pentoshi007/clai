import type { ToolCall, ToolDefinition } from "../../../types.js";
import type { BoundCall } from "../contracts.js";
import { PARALLEL_SAFE_TOOLS } from "../../../tools/registry.js";
import { classifyToolCall } from "../../../safety/classifier.js";
import { filesystemPermission } from "../../../safety/filesystem-permissions.js";
import { DEFAULT_PERMISSION_MODE, type PermissionMode } from "../../../safety/permission-mode.js";
import type { EngagementScope } from "../../../store/scope.js";
import { foregroundVerification } from "./verification-command.js";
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
      description: "Batch independent foreground checks together with []. List earlier 1-based calls only for required successes. Use separate batches for shared outputs, ports or locks.",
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
  const verification = foregroundVerification(bound.call);
  const scheduled = verification ? { ...bound, verification } : bound;
  if (!SCHEDULABLE.has(name) || !Object.hasOwn(args, "after")) return scheduled;
  const { after, ...inputs } = args;
  const prerequisites = prerequisiteNumbers(after, bound.callNumber, slots);
  return { ...scheduled, call: { name, args: inputs }, prerequisites };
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

function isInspection(name: string, args: string[]): boolean {
  if (name === "git" && GIT_INSPECTIONS.has(args[0] ?? "")) return !args.some(arg => GIT_SIDE_EFFECT.test(arg));
  return isReadOnlyInspection(name, args) || isVersionCheck(name, args) || SIMPLE_PROBES.has(name);
}

function shareableSegment({ words }: PermissionSegment, explicit: boolean): boolean {
  const wrapped = /^g?timeout$/.test(words[0]!.value) && /^\d+[smh]?$/.test(words[1]?.value ?? "");
  const [executable, ...args] = words.slice(wrapped ? 2 : 0).map(word => word.value);
  if (!executable) return false;
  const name = executable.toLowerCase().replace(/\.exe$/, "");
  if (isInspection(name, args)) return true;
  if (!explicit) return false;
  if (name === "curl") return args.every(arg => /^(?:-[sSfILk]+$|https?:\/\/)/.test(arg));
  return isInlineProbe(name, args);
}

function canShareShell(call: ToolCall, binding: BoundCall | undefined): boolean {
  const segments = foregroundShellSegments(call);
  const explicit = Array.isArray(binding?.prerequisites);
  const first = segments[0]?.words;
  const skipDirectory = first?.[0]?.value === "cd" && first.length === 2;
  const probes = skipDirectory ? segments.slice(1) : segments;
  return probes.length > 0 && probes.every(segment => shareableSegment(segment, explicit));
}

export function canShareBatch(call: ToolCall, binding: BoundCall | undefined): boolean {
  if (call.name === "shell.exec") return Boolean(binding?.verification) || canShareShell(call, binding);
  if (call.name === "http.fetch") return /^(GET|HEAD)$/i.test(String(call.args.method ?? "GET"));
  return PARALLEL_SAFE_TOOLS.has(call.name);
}

export function batchLane(
  call: ToolCall, binding: BoundCall | undefined, scope?: EngagementScope, mode: PermissionMode = DEFAULT_PERMISSION_MODE,
): boolean | "verification" {
  if (!canShareBatch(call, binding)) return false;
  const { level } = classifyToolCall(call, { scope });
  if (!binding?.verification) return level === "safe";
  if (level === "block" || (level === "confirm" && mode === "default")) return false;
  if (filesystemPermission(call, mode) === "confirm") return false;
  return "verification";
}

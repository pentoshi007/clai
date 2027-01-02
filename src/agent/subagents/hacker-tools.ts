import { resolve } from "node:path";
import { modelSupportsVision } from "../../llm/capabilities.js";
import { classifyToolCall, isPentestToolCall } from "../../safety/classifier.js";
import { TOOL_DEFINITIONS } from "../../tools/definitions.js";
import { mcpCodeEnabled } from "../../tools/definitions/mcp-code.js";
import type { ToolRunOptions } from "../../tools/tool-types.js";
import type { ToolCall, ToolDefinition, ToolResult } from "../../types.js";
import { parseFsReadInput } from "../../tools/fs/read-input.js";
import { boundFsReadOutput, isFsReadMultiOutput, skillReadOutput } from "../../tools/fs/read-sections.js";
import { HACKER_SESSION_TOOLS, isSessionTool } from "./session-tools.js";
import { HackerScopeGuard, isOutboundTargetCall } from "./hacker-scope-guard.js";
import { hackerShellVariables } from "./hacker-shell-writes.js";
import { HackerReferenceGate, supermanReferencePath } from "./hacker-references.js";
import type { HackerSubagentRole } from "./hacker-types.js";
import type { SubagentToolAuthorizer } from "./types.js";

const HACKER_READ_MAX_BYTES = 64_000;
const HACKER_READ_LIMIT = 2000;
const HACKER_OUTPUT_LIMIT = 24_000;
const HACKER_SHELL_MAX_TIMEOUT_MS = 1_800_000;
const MUTATIONS: ReadonlySet<string> = new Set(["fs.write", "fs.writeMany", "fs.edit", "fs.replaceLines", "fs.append", "fs.delete"]);

const OFFENSIVE_TOOLS = [
  "fs.read", "fs.write", "fs.writeMany", "fs.edit", "fs.replaceLines", "fs.append", "fs.delete",
  "shell.exec", "shell.jobs", "shell.tail", "shell.wait", "shell.stop",
  "terminal.start", "terminal.send", "terminal.read", "terminal.status", "terminal.list", "terminal.close",
  "web.search", "web.fetch", "pdf.read", "image.view", "image.ocr",
  "skill.load", "skill.list",
  "creds.list", "creds.get",
  "mcp.list", "mcp.tools", "mcp.call", "mcp.enable", "mcp.connect", "rea.manage",
] as const;

const REVIEWER_TOOLS = [
  "fs.read", "fs.write", "fs.edit", "fs.append",
  "shell.exec", "shell.jobs", "shell.tail", "shell.wait", "shell.stop",
  "web.search", "web.fetch", "pdf.read", "image.view", "image.ocr",
  "skill.load", "skill.list",
] as const;

const REPORTER_TOOLS = [
  "fs.read", "fs.write", "fs.writeMany", "fs.edit", "fs.replaceLines", "fs.append",
  "shell.exec", "pdf.read", "image.view", "image.ocr",
  "skill.load", "skill.list",
] as const;

const MCP_CODE_TOOLS = ["mcp.execute", "mcp.search"] as const;

function baseToolNames(role: HackerSubagentRole): readonly string[] {
  if (role === "hacker_reviewer") return REVIEWER_TOOLS;
  if (role === "hacker_reporter") return REPORTER_TOOLS;
  return OFFENSIVE_TOOLS;
}

export function hackerRoleToolNames(role: HackerSubagentRole): ReadonlySet<string> {
  const code = role === "hacker_reviewer" || role === "hacker_reporter" || !mcpCodeEnabled() ? [] : MCP_CODE_TOOLS;
  return new Set([...baseToolNames(role), ...code, ...HACKER_SESSION_TOOLS.map((tool) => tool.name)]);
}

function definitionsFor(names: ReadonlySet<string>): ToolDefinition[] {
  const core = TOOL_DEFINITIONS.filter(tool => names.has(tool.name) && !isSessionTool(tool.name));
  return [...core, ...HACKER_SESSION_TOOLS];
}

export const HACKER_ROLE_TOOL_NAMES: Readonly<Record<HackerSubagentRole, ReadonlySet<string>>> = Object.freeze({
  hacker_recon: hackerRoleToolNames("hacker_recon"),
  hacker_tester: hackerRoleToolNames("hacker_tester"),
  hacker_reviewer: hackerRoleToolNames("hacker_reviewer"),
  hacker_validator: hackerRoleToolNames("hacker_validator"),
  hacker_reporter: hackerRoleToolNames("hacker_reporter"),
});

export const HACKER_ROLE_TOOLS: Readonly<Record<HackerSubagentRole, readonly ToolDefinition[]>> = Object.freeze({
  hacker_recon: definitionsFor(HACKER_ROLE_TOOL_NAMES.hacker_recon),
  hacker_tester: definitionsFor(HACKER_ROLE_TOOL_NAMES.hacker_tester),
  hacker_reviewer: definitionsFor(HACKER_ROLE_TOOL_NAMES.hacker_reviewer),
  hacker_validator: definitionsFor(HACKER_ROLE_TOOL_NAMES.hacker_validator),
  hacker_reporter: definitionsFor(HACKER_ROLE_TOOL_NAMES.hacker_reporter),
});

export function hackerToolsForRoute(role: HackerSubagentRole, provider: Parameters<typeof modelSupportsVision>[0], model: string): { tools: ToolDefinition[]; toolNames: ReadonlySet<string> } {
  const vision = modelSupportsVision(provider, model);
  const allNames = hackerRoleToolNames(role);
  const toolNames = vision ? allNames : new Set([...allNames].filter((name) => name !== "image.view"));
  const tools = structuredClone(definitionsFor(toolNames));
  return { tools, toolNames };
}

export interface HackerCallContext {
  readonly role: HackerSubagentRole;
  readonly targetDir: string;
  readonly runDir: string;
  readonly sharedDir: string;
  readonly ownedSurfaceIds: readonly string[];
  readonly parentFindingIds?: readonly string[] | undefined;
  readonly requiredReferences: readonly string[];
  readonly sessionId: string;
  readonly scopeGuard: HackerScopeGuard;
  readonly references: HackerReferenceGate;
  readonly authorize?: SubagentToolAuthorizer | undefined;
  readonly onMutation?: ((path: string) => void) | undefined;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {};

function workerPath(context: HackerCallContext, value: string): string {
  const path = value.trim();
  const projectRelative = /^(?:\.clai-orchestration|surfaces|evidence|submission|findings|shared|ledger\.md|scope\.md|summary\.json)(?:[\\/]|$)/i;
  const bare = path.replace(/^(?:\.[\\/])+/, "");
  return resolve(projectRelative.test(bare) ? context.targetDir : context.runDir, path);
}

function prepareFsRead(context: HackerCallContext, args: Record<string, unknown>): Record<string, unknown> {
  const input = parseFsReadInput(args);
  if (!input.ok) return args;
  const files = input.files.map((file) => {
    const maxBytes = Math.min(file.maxBytes ?? HACKER_READ_MAX_BYTES, HACKER_READ_MAX_BYTES);
    const safe = { ...file, path: workerPath(context, file.path), maxBytes };
    if (file.limit !== undefined) safe.limit = Math.min(file.limit, HACKER_READ_LIMIT);
    return safe;
  });
  return input.multiple ? { files } : files[0]!;
}

function prepareShell(context: HackerCallContext, args: Record<string, unknown>): Record<string, unknown> {
  const command = typeof args.command === "string" ? args.command.trim() : "";
  if (!command) throw new Error("Invalid command");
  const cwd = typeof args.cwd === "string" && args.cwd.trim() ? workerPath(context, args.cwd) : context.runDir;
  const requested = typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs) && args.timeoutMs > 0 ? args.timeoutMs : undefined;
  const timeoutMs = requested === undefined ? undefined : Math.min(Math.max(1000, Math.trunc(requested)), HACKER_SHELL_MAX_TIMEOUT_MS);
  return { ...args, command, cwd, ...(timeoutMs !== undefined ? { timeoutMs } : {}) };
}

function preparePaths(context: HackerCallContext, call: ToolCall): ToolCall {
  const args = record(call.args);
  const map = (path: unknown) => typeof path === "string" && path.trim() ? workerPath(context, path) : path;
  if (call.name === "fs.writeMany" && Array.isArray(args.files)) {
    return { name: call.name, args: { ...args, files: args.files.map((file) => ({ ...record(file), path: map(record(file).path) })) } };
  }
  if (args.path !== undefined) args.path = map(args.path);
  if (args.cwd !== undefined) args.cwd = map(args.cwd);
  if (call.name === "terminal.start" && !args.cwd) args.cwd = context.runDir;
  if (Array.isArray(args.paths)) args.paths = args.paths.map(map);
  return { name: call.name, args };
}

export async function prepareHackerCall(context: HackerCallContext, call: ToolCall): Promise<ToolCall> {
  if (!hackerRoleToolNames(context.role).has(call.name)) throw new Error(`Tool denied: ${call.name}`);
  if (isSessionTool(call.name)) return call;
  if (call.name === "fs.read") return { name: call.name, args: prepareFsRead(context, record(call.args)) };
  if (call.name === "shell.exec") return { name: call.name, args: prepareShell(context, record(call.args)) };
  return preparePaths(context, call);
}

function isFullText(text: string): boolean {
  return !text.includes("hasMore=true") && !text.includes("Output clipped") && !text.includes("# Content capped at maxBytes");
}

interface ReadBlock {
  readonly path: string;
  readonly body: string;
}

const BLOCK_HEADER = /^# fs\.read file=\d+\/\d+ path=(.+) status=(ok|failed)\r?$/;

function headerPath(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "string" ? parsed : raw;
  } catch {
    return raw.replace(/^"|"$/g, "");
  }
}

function wrappedReadBlocks(lines: readonly string[]): ReadBlock[] {
  const blocks: { path: string; body: string[] }[] = [];
  let current: { path: string; body: string[] } | undefined;
  for (const line of lines) {
    const match = BLOCK_HEADER.exec(line);
    if (match) {
      current = { path: headerPath(match[1]!), body: [] };
      if (match[2] === "ok") blocks.push(current);
      continue;
    }
    if (line.startsWith("# end fs.read file=")) {
      current = undefined;
      continue;
    }
    current?.body.push(line);
  }
  return blocks.map((block) => ({ path: block.path, body: block.body.join("\n") }));
}

function readBlocks(call: ToolCall, output: string): ReadBlock[] {
  const wrapped = wrappedReadBlocks(output.split("\n"));
  if (wrapped.length) return wrapped;
  if (typeof call.args.path !== "string" || call.args.pattern !== undefined) return [];
  return [{ path: call.args.path, body: output }];
}

const LINE_RANGE = /^# fs\.read path=.*? lines=(\d+)-(\d+) of (\d+)(?:\+)? bytes=/m;

function patternRead(call: ToolCall, path: string): boolean {
  if (!Array.isArray(call.args.files)) return false;
  const target = resolve(path);
  const entry = (call.args.files as readonly unknown[]).find((item) => resolve(String(record(item).path ?? "")) === target);
  return record(entry).pattern !== undefined;
}

function recordBlockRead(context: HackerCallContext, call: ToolCall, block: ReadBlock): void {
  if (patternRead(call, block.path)) return;
  const range = LINE_RANGE.exec(block.body);
  if (!range) {
    if (isFullText(block.body)) context.references.recordRead(block.path, true);
    return;
  }
  const start = Number(range[1]);
  const rawEnd = Number(range[2]);
  const total = Number(range[3]);
  const capped = block.body.includes("# Content capped at maxBytes") || block.body.includes("# Output clipped");
  const end = capped ? start - 1 : rawEnd;
  const complete = !block.body.includes("hasMore=true") && !capped;
  context.references.recordRead(block.path, { start, end, total, complete });
}

function recordReadReferences(context: HackerCallContext, call: ToolCall, result: ToolResult): void {
  if (call.name !== "fs.read" || !result.ok) return;
  for (const block of readBlocks(call, result.output)) recordBlockRead(context, call, block);
}

function referenceReminder(missing: readonly string[]): string {
  const paths = missing.map((name) => supermanReferencePath(name) ?? `references/${name}`);
  return `[Reference reminder] Required references not yet read in full: ${paths.join(", ")}. Read them before continuing probes; you may also fs.read any other reference under the skill's references/ directory that fits your assigned work, target and scope.`;
}

async function authorizeCall(context: HackerCallContext, call: ToolCall): Promise<void> {
  const decision = classifyToolCall(call);
  if (decision.level === "block") throw new Error(`Blocked: ${call.name} — ${decision.reason}. Use a safer allowed method.`);
  const gated = decision.level === "confirm" || isPentestToolCall(call) || call.name === "creds.get";
  if (!gated) return;
  if (!context.authorize || !(await context.authorize(call, decision))) {
    const reason = isPentestToolCall(call) ? "Network tool requires session authorization" : decision.reason;
    throw new Error(`Denied by the session permission policy: ${call.name} — ${reason}. Report what remains in your report.`);
  }
}

function mutationTargets(call: ToolCall): readonly string[] {
  const args = call.args ?? {};
  if (call.name === "fs.writeMany" && Array.isArray(args.files)) {
    return args.files.map((file) => record(file).path).filter((path): path is string => typeof path === "string");
  }
  return typeof args.path === "string" ? [args.path] : [];
}

function withNotes(result: ToolResult, notes: readonly string[]): ToolResult {
  return notes.length ? { ...result, output: [result.output, ...notes].join("\n\n") } : result;
}

function runOptions(context: HackerCallContext, call: ToolCall, options: ToolRunOptions): ToolRunOptions {
  return call.name === "shell.exec" ? { ...options, env: { ...options.env, ...hackerShellVariables(context) } } : options;
}

export async function executeHackerCall(
  context: HackerCallContext,
  call: ToolCall,
  execute: (call: ToolCall, options: ToolRunOptions) => Promise<ToolResult>,
  options: ToolRunOptions,
): Promise<ToolResult> {
  options.signal?.throwIfAborted();
  if (!hackerRoleToolNames(context.role).has(call.name)) throw new Error(`Tool denied: ${call.name}`);
  const probing = (context.role === "hacker_recon" || context.role === "hacker_tester") && isOutboundTargetCall(call);
  const missing = probing ? context.references.missing(context.requiredReferences) : [];
  const notes: string[] = [];
  const release = await context.scopeGuard.authorize(call, options.signal, (note) => notes.push(note));
  try {
    await authorizeCall(context, call);
    options.signal?.throwIfAborted();
    const result = await execute(call, runOptions(context, call, options));
    context.scopeGuard.recordCompleted(call, result);
    recordReadReferences(context, call, result);
    if (result.ok && MUTATIONS.has(call.name)) {
      for (const target of mutationTargets(call)) context.onMutation?.(target);
    }
    options.signal?.throwIfAborted();
    if (missing.length) notes.push(referenceReminder(missing));
    return withNotes(result, notes);
  } finally {
    release();
  }
}

function boundHackerOutput(text: string, limit: number): string {
  if (isFsReadMultiOutput(text)) return boundFsReadOutput(text, limit);
  const suffix = "\n[Output truncated; narrow the query or page the file. Coverage is incomplete.]";
  return text.length > limit ? text.slice(0, limit - suffix.length) + suffix : text;
}

export function formatHackerOutput(name: string, result: ToolResult, allowance = HACKER_OUTPUT_LIMIT): Pick<ToolResult, "ok" | "output"> {
  const multiple = name === "fs.read" && isFsReadMultiOutput(result.output);
  const prefix = result.ok ? "Success:" : "Error:";
  const text = `${prefix}${multiple ? "\n" : " "}${skillReadOutput(result, HACKER_READ_MAX_BYTES)}`;
  const instructions = name === "skill.load" || Boolean(result.skillDocument);
  const output = instructions ? text : boundHackerOutput(text, allowance);
  if (output.length <= allowance) return { ok: result.ok, output };
  if (instructions) return { ok: false, output: "Error: Not enough context for the complete skill. No instructions loaded." };
  return { ok: result.ok, output: boundHackerOutput(output, allowance) };
}

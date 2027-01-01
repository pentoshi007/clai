import { isAbsolute, resolve } from "node:path";
import { requiresWorkerConsent } from "./worker-approval.js";
import { classifyToolCall, isPentestToolCall } from "../../safety/classifier.js";
import { TOOL_DEFINITIONS } from "../../tools/definitions.js";
import type { ToolRunOptions } from "../../tools/tool-types.js";
import type { ToolCall, ToolDefinition, ToolResult } from "../../types.js";
import { parseFsReadInput } from "../../tools/fs/read-input.js";
import { prepareReadOnlyCall, READ_ONLY_TOOLS, workerToolResult, type ReadOnlyRegistry } from "./read-only-tools.js";
import { displayScope, scopeContains } from "./scope.js";
import { checkWorkspaceTarget, shellWrites } from "./write-boundary.js";
import { childCommandRefusal } from "./child-shell-policy.js";
import { checkChildEngagement, NO_ENGAGEMENT, withEngagementNote, type ChildEngagement } from "./child-engagement.js";
import { workerInspectionCommand } from "./inspection.js";
import type { SubagentSibling, SubagentToolAuthorizer, SubagentWorkspace } from "./types.js";
import { isLinkedPath, rewriteWorkspaceCommand, sourcePath, sourceWorkspaceCommand, workspacePath } from "./workspace.js";

const MUTATION_TOOLS = ["fs.write", "fs.writeMany", "fs.edit", "fs.replaceLines", "fs.append", "fs.delete"] as const;
const MUTATIONS: ReadonlySet<string> = new Set(MUTATION_TOOLS);
const SHELL_DEFAULT_TIMEOUT_MS = 120_000;
const SHELL_MAX_TIMEOUT_MS = 600_000;

const shellTool: ToolDefinition = {
  ...TOOL_DEFINITIONS.find((tool) => tool.name === "shell.exec")!,
  description: "Run a foreground shell command in your workspace (build, test, lint, typecheck, search, git inspection). Commands run synchronously; timeoutMs defaults to 120000 and is capped at 600000.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", minLength: 1 },
      cwd: { type: "string" },
      timeoutMs: { type: "integer", minimum: 1000, maximum: SHELL_MAX_TIMEOUT_MS },
    },
    required: ["command"],
    additionalProperties: false,
  },
};

export const IMPLEMENT_TOOLS: ToolDefinition[] = [
  ...READ_ONLY_TOOLS.filter((tool) => tool.name !== "shell.exec"),
  shellTool,
  ...MUTATION_TOOLS.map((name) => TOOL_DEFINITIONS.find((tool) => tool.name === name)!).filter(Boolean),
];

export const IMPLEMENT_TOOL_NAMES: ReadonlySet<string> = new Set(IMPLEMENT_TOOLS.map((tool) => tool.name));

export interface ImplementCallContext {
  readonly workspace: SubagentWorkspace;
  readonly scope: readonly string[];
  readonly authorize?: SubagentToolAuthorizer | undefined;
  readonly siblings?: (() => readonly SubagentSibling[]) | undefined;
  readonly onMutation?: ((path: string) => void) | undefined;
  readonly engagement?: ChildEngagement | undefined;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {};

const mapped = (context: ImplementCallContext, value: unknown): unknown =>
  typeof value === "string" && value.trim() ? workspacePath(context.workspace, value.trim()) : value;

function owner(context: ImplementCallContext, path: string): string {
  const sibling = context.siblings?.().find((entry) => entry.mode === "implement" && scopeContains(entry.scope, path));
  return sibling ? ` It belongs to concurrent subagent "${sibling.title}" (${sibling.id}).` : "";
}

function writablePath(context: ImplementCallContext, value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("A non-empty path is required.");
  const { workspace } = context;
  const target = workspacePath(workspace, value.trim());
  const original = workspace.isolation === "shared" ? target : sourcePath(workspace, target);
  if (original === undefined) throw new Error(`Write denied: ${value} is outside your workspace ${workspace.cwd}.`);
  if (isLinkedPath(workspace, target)) throw new Error(`Write denied: ${value} is a dependency directory shared with the main workspace. Report dependency changes under Handoff instead.`);
  if (!scopeContains(context.scope, original)) {
    throw new Error(`Write denied: ${value} is outside your owned scope (${displayScope(context.scope, workspace.source).join(", ")}).${owner(context, original)} Do not work around this; describe the needed change under Handoff.`);
  }
  return target;
}

function prepareMutation(context: ImplementCallContext, call: ToolCall): ToolCall {
  const args = record(call.args);
  if (call.name === "fs.writeMany") {
    if (!Array.isArray(args.files)) throw new Error('fs.writeMany requires a "files" array of { path, content } objects');
    return { name: call.name, args: { ...args, files: args.files.map((file) => {
      const entry = record(file);
      return { ...entry, path: writablePath(context, entry.path) };
    }) } };
  }
  return { name: call.name, args: { ...args, path: writablePath(context, args.path) } };
}

function shellCwd(workspace: SubagentWorkspace, value: unknown): string {
  const cwd = typeof value === "string" && value.trim() ? workspacePath(workspace, value.trim()) : workspace.cwd;
  if (sourcePath(workspace, cwd) === undefined || isLinkedPath(workspace, cwd)) {
    throw new Error(`Command denied: cwd ${value} is outside your workspace ${workspace.cwd}.`);
  }
  return cwd;
}

function shellTimeout(value: unknown): number {
  const requested = typeof value === "number" && Number.isFinite(value) && value > 0 ? value : SHELL_DEFAULT_TIMEOUT_MS;
  return Math.min(Math.max(1000, Math.trunc(requested)), SHELL_MAX_TIMEOUT_MS);
}

function policyCommand(workspace: SubagentWorkspace, call: ToolCall, cwd: string): string {
  const command = String(call.args.command);
  if (workspace.isolation === "worktree") {
    const refusal = childCommandRefusal(command, { isolation: "worktree", windowsShell: process.platform === "win32" });
    if (refusal) throw new Error(refusal);
    return command;
  }
  const inspection = workerInspectionCommand(call);
  if (inspection === undefined) throw new Error("Shared workspace: use inspection commands only. Hand off executable checks to the parent.");
  if (shellWrites(call, cwd).length) throw new Error("Use scoped filesystem tools for edits, not shell writes.");
  return inspection;
}

function prepareShell(context: ImplementCallContext, call: ToolCall): ToolCall {
  const args = record(call.args);
  const command = typeof args.command === "string" ? args.command.trim() : "";
  if (!command) throw new Error("Invalid command");
  const { workspace } = context;
  const cwd = shellCwd(workspace, args.cwd);
  const prepared = { name: call.name, args: {
    command: rewriteWorkspaceCommand(workspace, command), cwd, timeoutMs: shellTimeout(args.timeoutMs),
  } };
  return { name: call.name, args: { ...prepared.args, command: policyCommand(workspace, prepared, cwd) } };
}

async function prepareRead(context: ImplementCallContext, call: ToolCall): Promise<ToolCall> {
  const args = record(call.args);
  if (call.name === "fs.read") {
    const input = parseFsReadInput(args);
    if (input.ok && input.multiple) args.files = input.files.map((file) => ({ ...file, path: mapped(context, file.path) }));
    else args.path = mapped(context, args.path);
  } else {
    if (args.path !== undefined) args.path = mapped(context, args.path);
    if (Array.isArray(args.paths)) args.paths = args.paths.map((path) => mapped(context, path));
  }
  return prepareReadOnlyCall(context.workspace.cwd, { name: call.name, args });
}

export async function prepareImplementCall(context: ImplementCallContext, call: ToolCall): Promise<ToolCall> {
  if (!IMPLEMENT_TOOL_NAMES.has(call.name)) throw new Error(`Tool denied: ${call.name}`);
  if (MUTATIONS.has(call.name)) return prepareMutation(context, call);
  if (call.name === "shell.exec") return prepareShell(context, call);
  return prepareRead(context, call);
}

function sourceView(context: ImplementCallContext, call: ToolCall): ToolCall {
  const { workspace } = context;
  if (workspace.isolation === "shared") return call;
  const args = record(call.args);
  const back = (value: unknown): unknown => typeof value === "string" ? sourcePath(workspace, value) ?? value : value;
  if (typeof args.path === "string") args.path = back(args.path);
  if (typeof args.cwd === "string") args.cwd = back(args.cwd);
  if (Array.isArray(args.paths)) args.paths = args.paths.map(back);
  if (Array.isArray(args.files)) args.files = args.files.map((file) => {
    const entry = record(file);
    return typeof entry.path === "string" ? { ...entry, path: back(entry.path) } : file;
  });
  if (typeof args.command === "string") args.command = sourceWorkspaceCommand(workspace, args.command);
  return { name: call.name, args };
}

async function authorize(context: ImplementCallContext, call: ToolCall): Promise<void> {
  const subject = sourceView(context, call);
  const decision = classifyToolCall(subject);
  if (decision.level === "block") throw new Error(`Blocked: ${call.name} — ${decision.reason}. Use a safer allowed method.`);
  const gated = decision.level === "confirm" || requiresWorkerConsent(subject) || isPentestToolCall(subject);
  if (!gated) return;
  if (!context.authorize || !(await context.authorize(subject, decision))) {
    const reason = isPentestToolCall(subject) ? "Network tool requires session authorization" : decision.reason;
    throw new Error(`Denied by the session permission policy: ${call.name} — ${reason}. Report what remains under Handoff.`);
  }
}

const readsInsideWorkspace = (context: ImplementCallContext, call: ToolCall): boolean => {
  const args = record(call.args);
  const paths = [args.path, ...(Array.isArray(args.paths) ? args.paths : []), ...(Array.isArray(args.files) ? args.files.map((file) => record(file).path) : [])]
    .filter((path): path is string => typeof path === "string" && isAbsolute(path));
  return paths.length > 0 && paths.every((path) => sourcePath(context.workspace, resolve(path)) !== undefined);
};

function mutationTargets(call: ToolCall): unknown[] {
  const args = record(call.args);
  return call.name === "fs.writeMany" && Array.isArray(args.files) ? args.files.map((file) => record(file).path) : [args.path];
}

async function checkCallTargets(context: ImplementCallContext, call: ToolCall): Promise<void> {
  const { checkout } = context.workspace;
  if (MUTATIONS.has(call.name)) {
    for (const target of mutationTargets(call)) await checkWorkspaceTarget(checkout, writablePath(context, target));
    return;
  }
  const cwd = call.args.cwd;
  if (call.name === "shell.exec" && typeof cwd === "string" && cwd !== checkout) await checkWorkspaceTarget(checkout, cwd);
}

function recordMutations(context: ImplementCallContext, call: ToolCall): void {
  const { workspace } = context;
  for (const target of mutationTargets(call)) {
    if (typeof target !== "string") continue;
    const original = workspace.isolation === "shared" ? target : sourcePath(workspace, target);
    if (original) context.onMutation?.(original);
  }
}

export async function executeImplementCall(
  context: ImplementCallContext,
  call: ToolCall,
  execute: ReadOnlyRegistry,
  options: ToolRunOptions,
): Promise<ToolResult> {
  options.signal?.throwIfAborted();
  if (!IMPLEMENT_TOOL_NAMES.has(call.name)) throw new Error(`Tool denied: ${call.name}`);
  await authorize(context, call);
  await checkCallTargets(context, call);
  options.signal?.throwIfAborted();
  const clearance = context.engagement ? await checkChildEngagement(call, context.engagement) : NO_ENGAGEMENT;
  try {
    const confirmed = !MUTATIONS.has(call.name) && call.name !== "shell.exec" && readsInsideWorkspace(context, call);
    const result = await execute(call, { ...options, ...(confirmed ? { confirmed: true } : {}) });
    if (result.ok && MUTATIONS.has(call.name)) recordMutations(context, call);
    options.signal?.throwIfAborted();
    return withEngagementNote(workerToolResult(call.name, result), clearance);
  } finally {
    clearance.release();
  }
}

export function isImplementMutation(name: string): boolean {
  return MUTATIONS.has(name);
}

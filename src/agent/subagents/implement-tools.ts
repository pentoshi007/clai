import { isAbsolute, resolve } from "node:path";
import { tmpdir } from "node:os";
import { requiresWorkerConsent } from "./worker-approval.js";
import { classifyToolCall, isPentestToolCall } from "../../safety/classifier.js";
import { TOOL_DEFINITIONS } from "../../tools/definitions.js";
import type { ToolRunOptions } from "../../tools/tool-types.js";
import type { ToolCall, ToolDefinition, ToolResult } from "../../types.js";
import { parseFsReadInput } from "../../tools/fs/read-input.js";
import { prepareReadOnlyCall, READ_ONLY_TOOLS, workerToolResult, type ReadOnlyRegistry } from "./read-only-tools.js";
import { displayScope, scopeContains } from "./scope.js";
import { checkWorkspaceTarget } from "./write-boundary.js";
import { childCommandRefusal } from "./child-shell-policy.js";
import { checkChildEngagement, NO_ENGAGEMENT, withEngagementNote, type ChildEngagement } from "./child-engagement.js";
import type { SubagentSibling, SubagentToolAuthorizer, SubagentWorkspace } from "./types.js";
import type { ClaimPorts } from "./claims.js";
import type { ChangeJournal } from "./change-journal.js";
import { isWorkerInspection } from "./inspection.js";
import type { SharedCommandOutcome, SharedCommands } from "./shared-commands.js";
import type { MutationTool } from "../../tools/fs/file-versions.js";
import { resolveReal } from "./hacker-scope-guard.js";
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
  readonly checkClaims?: ClaimPorts["check"] | undefined;
  readonly grantClaims?: ClaimPorts["grant"] | undefined;
  readonly claimOwner?: ClaimPorts["ownerOf"] | undefined;
  readonly journal?: ChangeJournal | undefined;
  readonly commands?: SharedCommands | undefined;
}

interface WriteTarget {
  readonly value: string;
  readonly target: string;
  readonly original?: string | undefined;
}

const TEMP_DIRECTORY: readonly string[] = Object.freeze([tmpdir()]);
const MIB = 1024 * 1024;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {};

const mapped = (context: ImplementCallContext, value: unknown): unknown =>
  typeof value === "string" && value.trim() ? workspacePath(context.workspace, value.trim()) : value;

function owner(context: ImplementCallContext, path: string): string {
  const sibling = context.siblings?.().find((entry) => entry.mode === "implement" && scopeContains(entry.scope, path));
  return sibling ? ` It belongs to concurrent subagent "${sibling.title}" (${sibling.id}).` : "";
}

export const linkedWriteRefusal = (value: string): string =>
  `Write denied: ${value} is a dependency directory shared with the main workspace. Report dependency changes under Handoff instead.`;

function checkoutTarget(workspace: SubagentWorkspace, value: string, target: string): WriteTarget | undefined {
  const canonicalCheckout = resolveReal(workspace.checkout);
  if (!scopeContains([canonicalCheckout], target)) return undefined;
  const view = { ...workspace, checkout: canonicalCheckout };
  const original = workspace.isolation === "shared" ? target : sourcePath(view, target);
  if (original === undefined || !scopeContains([workspace.source], original)) return undefined;
  if (isLinkedPath(view, target)) throw new Error(linkedWriteRefusal(value));
  return { value, target, original };
}

function writeTarget(context: ImplementCallContext, value: unknown): WriteTarget {
  if (typeof value !== "string" || !value.trim()) throw new Error("A non-empty path is required.");
  const { workspace } = context;
  const target = workspacePath(workspace, value.trim());
  const canonicalTarget = resolveReal(target);
  const inside = checkoutTarget(workspace, value, canonicalTarget);
  if (inside) return inside;
  const scratch = scopeContains(TEMP_DIRECTORY, canonicalTarget) && !scopeContains([resolveReal(workspace.source)], canonicalTarget);
  if (scratch) return { value, target };
  throw new Error(`Write denied: ${value} is outside your workspace ${workspace.cwd}.`);
}

function scopeRefusal(context: ImplementCallContext, targets: readonly WriteTarget[]): string | undefined {
  const outside = targets.find(({ original }) => original !== undefined && !scopeContains(context.scope, original));
  if (!outside?.original) return undefined;
  const { workspace } = context;
  return `Write denied: ${outside.value} is outside your owned scope (${displayScope(context.scope, workspace.source).join(", ")}).${owner(context, outside.original)} Do not work around this; describe the needed change under Handoff.`;
}

function mutationTool(name: string): MutationTool {
  const tool = MUTATION_TOOLS.find((candidate) => candidate === name);
  if (!tool) throw new Error(`Tool denied: ${name}`);
  return tool;
}

const claimedPaths = (targets: readonly WriteTarget[]): string[] =>
  targets.flatMap(({ original }) => original === undefined ? [] : [original]);

async function checkOwnership(context: ImplementCallContext, call: ToolCall, targets: readonly WriteTarget[]): Promise<void> {
  if (!context.checkClaims) {
    const refusal = scopeRefusal(context, targets);
    if (refusal) throw new Error(refusal);
    return;
  }
  const paths = claimedPaths(targets);
  const decision = paths.length ? await context.checkClaims(paths, mutationTool(call.name)) : undefined;
  if (decision && !decision.ok) throw new Error(decision.reason);
}

function mutationEntries(call: ToolCall): unknown[] {
  const args = record(call.args);
  if (call.name !== "fs.writeMany") return [args.path];
  if (!Array.isArray(args.files)) throw new Error('fs.writeMany requires a "files" array of { path, content } objects');
  return args.files.map((file) => record(file).path);
}

async function checkDeleteBudget(context: ImplementCallContext, call: ToolCall, targets: readonly WriteTarget[]): Promise<void> {
  if (call.name !== "fs.delete" || record(call.args).recursive !== true || !context.journal) return;
  const { fits, bytes } = await context.journal.deleteBudget(targets.map(({ target }) => target));
  if (fits) return;
  throw new Error(`Too large to keep a revert copy: ${targets[0]!.value} holds ${Math.ceil(bytes / MIB)} MiB outside dependency folders. Delete specific paths, or ask the parent with main.send.`);
}

async function prepareMutation(context: ImplementCallContext, call: ToolCall): Promise<ToolCall> {
  const args = record(call.args);
  const targets = mutationEntries(call).map((value) => writeTarget(context, value));
  await checkOwnership(context, call, targets);
  await checkDeleteBudget(context, call, targets);
  if (call.name !== "fs.writeMany") return { name: call.name, args: { ...args, path: targets[0]!.target } };
  const files = (args.files as unknown[]).map((file, index) => ({ ...record(file), path: targets[index]!.target }));
  return { name: call.name, args: { ...args, files } };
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

const noOwner = (): undefined => undefined;

function policyCommand(context: ImplementCallContext, command: string, cwd: string): string {
  const refusal = childCommandRefusal(command, {
    cwd, isolation: context.workspace.isolation, windowsShell: process.platform === "win32", ownerOf: context.claimOwner ?? noOwner,
  });
  if (refusal) throw new Error(refusal);
  return command;
}

function prepareShell(context: ImplementCallContext, call: ToolCall): ToolCall {
  const args = record(call.args);
  const command = typeof args.command === "string" ? args.command.trim() : "";
  if (!command) throw new Error("Invalid command");
  const { workspace } = context;
  const cwd = shellCwd(workspace, args.cwd);
  return { name: call.name, args: {
    command: policyCommand(context, rewriteWorkspaceCommand(workspace, command), cwd), cwd, timeoutMs: shellTimeout(args.timeoutMs),
  } };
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

async function checkCallTargets(context: ImplementCallContext, call: ToolCall): Promise<void> {
  const { checkout } = context.workspace;
  if (MUTATIONS.has(call.name)) {
    for (const { target, original } of mutationEntries(call).map((value) => writeTarget(context, value))) {
      if (original !== undefined) await checkWorkspaceTarget(checkout, target);
    }
    return;
  }
  const cwd = call.args.cwd;
  if (call.name === "shell.exec" && typeof cwd === "string" && cwd !== checkout) await checkWorkspaceTarget(checkout, cwd);
}

function recordMutations(context: ImplementCallContext, call: ToolCall): void {
  for (const { original } of mutationEntries(call).map((value) => writeTarget(context, value))) {
    if (original) context.onMutation?.(original);
  }
}

async function grantWrite(context: ImplementCallContext, call: ToolCall): Promise<string | undefined> {
  if (!MUTATIONS.has(call.name) || !context.grantClaims) return undefined;
  const paths = claimedPaths(mutationEntries(call).map((value) => writeTarget(context, value)));
  if (!paths.length) return undefined;
  const decision = await context.grantClaims(paths, mutationTool(call.name));
  if (!decision.ok) throw new Error(decision.reason);
  return decision.note;
}

function readPaths(call: ToolCall): string[] {
  const args = record(call.args);
  const paths = Array.isArray(args.files) ? args.files.map((file) => record(file).path) : [args.path];
  return paths.filter((path): path is string => typeof path === "string");
}

function ownerNote(context: ImplementCallContext, call: ToolCall): string | undefined {
  if (call.name !== "fs.read" || !context.claimOwner) return undefined;
  const paths = readPaths(call);
  const notes = paths.flatMap((path) => {
    const original = sourcePath(context.workspace, path);
    const found = original === undefined ? undefined : context.claimOwner?.(original);
    if (!found) return [];
    const line = `Owned by "${found.title}"; ask the parent with main.send to change it.`;
    return [paths.length > 1 ? `${original}: ${line}` : line];
  });
  return notes.length ? notes.join("\n") : undefined;
}

const withNote = (result: ToolResult, note: string | undefined): ToolResult =>
  note ? { ...result, output: `${result.output}\n${note}` } : result;

const sharedCommand = (context: ImplementCallContext, call: ToolCall): SharedCommands | undefined =>
  call.name === "shell.exec" && !isWorkerInspection(call) ? context.commands : undefined;

async function runCall(context: ImplementCallContext, call: ToolCall, execute: ReadOnlyRegistry, options: ToolRunOptions): Promise<SharedCommandOutcome<ToolResult>> {
  const confirmed = !MUTATIONS.has(call.name) && call.name !== "shell.exec" && readsInsideWorkspace(context, call);
  const commands = sharedCommand(context, call);
  const effective = commands && call.name === "shell.exec" ? { name: call.name, args: { ...call.args, background: "never" } } : call;
  const runOptions = commands ? { ...options, monitor: undefined } : options;
  const work = () => execute(effective, { ...runOptions, ...(confirmed ? { confirmed: true } : {}) });
  return commands ? commands.run(String(call.args.command), "shell", work, options.signal) : { result: await work() };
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
    const claimed = await grantWrite(context, call);
    options.signal?.throwIfAborted();
    const { result, note } = await runCall(context, call, execute, options);
    if (result.ok && MUTATIONS.has(call.name)) recordMutations(context, call);
    options.signal?.throwIfAborted();
    const notes = [claimed ?? ownerNote(context, call), note, context.journal?.takeNotice()];
    return withEngagementNote(notes.reduce(withNote, workerToolResult(call.name, result)), clearance);
  } finally {
    clearance.release();
  }
}

export function isImplementMutation(name: string): boolean {
  return MUTATIONS.has(name);
}

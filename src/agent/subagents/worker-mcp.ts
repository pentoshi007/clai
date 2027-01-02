import { isAbsolute, resolve } from "node:path";
import type { McpRuntime } from "../../mcp/runtime.js";
import type { McpToolMetadata } from "../../mcp/types.js";
import { isCanonicalToolName } from "../../mcp/names.js";
import { McpScopedRuntime } from "../../mcp/scoped-runtime.js";
import type { RiskDecision } from "../../safety/classifier.js";
import { MCP_AGENT_TOOL_NAMES, MCP_CONTROL_TOOL_NAMES, TOOL_DEFINITIONS } from "../../tools/definitions.js";
import { mcpCodeDefinition, mcpCodeEnabled } from "../../tools/definitions/mcp-code.js";
import { mcpSearchDefinition } from "../../tools/definitions/mcp-search.js";
import { supportsMcpSearch } from "../../llm/mcp-search.js";
import { fromWireName } from "../../llm/tool-protocol.js";
import type { ToolRunOptions } from "../../tools/tool-types.js";
import type { ProviderId, ToolCall, ToolDefinition, ToolResult } from "../../types.js";
import { invalidToolCall } from "../turn/tool-call-preparation.js";
import { createMcpTurnContext } from "../turn/setup/mcp-context.js";
import { isReadOnlyMcpAgentTool, mcpAgentOutput, runMcpAgentTool } from "../turn/mcp-agent-tools.js";
import type { HackerScopeGuard } from "./hacker-scope-guard.js";
import type { HackerSubagentRole } from "./hacker-types.js";
import type { ClaimPorts } from "./claims.js";
import type { SharedCommands } from "./shared-commands.js";
import { linkedWriteRefusal } from "./implement-tools.js";
import { scopeContains } from "./scope.js";
import type { SubagentToolAuthorizer, SubagentWorkspace } from "./types.js";
import { isLinkedPath, sourcePath } from "./workspace.js";

const FULL_CONTROL_NAMES = [
  "rea.manage", "mcp.list", "mcp.tools", "mcp.call", "mcp.enable", "mcp.connect", "mcp.search",
] as const;

const RESEARCH_CONTROL_NAMES = ["mcp.list", "mcp.tools", "mcp.call", "mcp.enable", "mcp.search"] as const;

const PATH_ARGUMENTS = ["path", "paths", "file_path", "filePath", "source", "destination"] as const;

const MAIN_TREE_REFUSAL = "MCP writes from a worktree child land in the main tree; use the fs tools in your checkout.";

export interface SubagentMcpOptions {
  readonly mode: "research" | "implement";
  readonly role?: HackerSubagentRole | undefined;
  readonly authorize?: SubagentToolAuthorizer | undefined;
  readonly scopeGuard?: HackerScopeGuard | undefined;
  readonly claims?: (Pick<ClaimPorts, "check" | "grant"> & { readonly workspace: SubagentWorkspace; readonly commands?: SharedCommands | undefined }) | undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const deniedResult = (output: string): ToolResult => ({ ok: false, exitCode: 1, output });

const withNote = (result: ToolResult, note: string | undefined): ToolResult =>
  note ? { ...result, output: `${result.output}\n${note}` } : result;

function pathArguments(args: Record<string, unknown>): string[] {
  const direct = PATH_ARGUMENTS.flatMap((name) => {
    const value = args[name];
    return (Array.isArray(value) ? value : [value]).filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
  });
  const nested = Array.isArray(args.files)
    ? args.files.flatMap((entry) => isRecord(entry) && typeof entry.path === "string" && entry.path.trim().length > 0 ? [entry.path] : [])
    : [];
  return [...direct, ...nested];
}

function claimTarget(workspace: SubagentWorkspace, value: string): string | undefined {
  const target = resolve(value);
  const inProject = scopeContains([workspace.source], target);
  if (workspace.isolation === "shared") return inProject ? target : undefined;
  if (isLinkedPath(workspace, target)) throw new Error(linkedWriteRefusal(value));
  const original = sourcePath(workspace, target);
  if (original === undefined && inProject) throw new Error(MAIN_TREE_REFUSAL);
  return original;
}

const forSubagent = (tool: ToolDefinition): ToolDefinition =>
  tool.name === "mcp.enable"
    ? { ...tool, description: "Select MCP servers for this subagent only (isolated from the parent agent and sibling subagents). Pass server or servers by name, 'all' for live servers, or 'off' to disable for this subagent. Starts on-demand built-ins when needed." }
    : tool;

function canonicalMcpName(name: string): string {
  const trimmed = name.trim();
  if (MCP_AGENT_TOOL_NAMES.has(trimmed)) return trimmed;
  return fromWireName(trimmed) ?? trimmed;
}

export function isSubagentMcpCallName(name: string): boolean {
  const canonical = canonicalMcpName(name);
  return MCP_AGENT_TOOL_NAMES.has(canonical) || isCanonicalToolName(canonical);
}

export class SubagentMcp {
  readonly scoped: McpScopedRuntime;
  readonly controlNames: ReadonlySet<string>;
  private readonly readOnlyTargets: boolean;

  constructor(runtime: McpRuntime, private readonly options: SubagentMcpOptions) {
    this.readOnlyTargets = !options.role && options.mode === "research";
    const names = this.readOnlyTargets ? RESEARCH_CONTROL_NAMES : FULL_CONTROL_NAMES;
    this.controlNames = new Set([...names, ...(mcpCodeEnabled() && !this.readOnlyTargets ? ["mcp.execute"] : [])]);
    const guard = options.scopeGuard;
    const beforeCall = guard ? (_tool: McpToolMetadata, args: Record<string, unknown>) => guard.checkMcpArguments(args) : undefined;
    this.scoped = new McpScopedRuntime(runtime, runtime.getState().selection, beforeCall, this.readOnlyTargets);
  }

  handles(call: ToolCall): boolean {
    return isSubagentMcpCallName(call.name);
  }

  allowsName(name: string): boolean {
    const canonical = canonicalMcpName(name);
    return this.controlNames.has(canonical) || (isCanonicalToolName(canonical) && !MCP_AGENT_TOOL_NAMES.has(canonical));
  }

  schemasForRoute(provider: ProviderId, model: string): ToolDefinition[] {
    const base = TOOL_DEFINITIONS.filter((tool) => this.controlNames.has(tool.name)).map(forSubagent);
    const code = this.controlNames.has("mcp.execute") ? [mcpCodeDefinition] : [];
    const search = supportsMcpSearch(provider, model) ? [mcpSearchDefinition] : [];
    return structuredClone([...base, ...code, ...search]);
  }

  turnContext(nativeTools: boolean, prompt: string, limit: number) {
    return createMcpTurnContext(this.scoped, "agent", nativeTools, prompt, limit, this.controlNames.has("mcp.execute"));
  }

  async run(call: ToolCall, options: ToolRunOptions): Promise<ToolResult> {
    options.signal?.throwIfAborted();
    try {
      const name = canonicalMcpName(call.name);
      const normalized: ToolCall = name === call.name ? call : { name, args: call.args };
      if (normalized.name === "mcp.call") return await this.runGateway(normalized, options);
      if (MCP_CONTROL_TOOL_NAMES.has(normalized.name)) return await this.runControl(normalized, options);
      return await this.runTarget(normalized.name, normalized.args, options);
    } catch (error) {
      options.signal?.throwIfAborted();
      return deniedResult(error instanceof Error ? error.message : String(error));
    }
  }

  private async runGateway(call: ToolCall, options: ToolRunOptions): Promise<ToolResult> {
    const name = call.args.name;
    const inputArgs = call.args.arguments;
    const tool = typeof name === "string" && isRecord(inputArgs) ? this.scoped.getTool(name) : undefined;
    if (!tool || !isRecord(inputArgs)) {
      const invalid = invalidToolCall(call, this.scoped, "agent");
      return invalid?.result ?? deniedResult(this.scoped.unavailableToolMessage(typeof name === "string" ? name : "mcp.call"));
    }
    const invalid = invalidToolCall({ name: tool.canonicalName, args: inputArgs }, this.scoped, "agent");
    if (invalid) return invalid.result;
    return this.runTarget(tool.canonicalName, inputArgs, options);
  }

  private async runControl(call: ToolCall, options: ToolRunOptions): Promise<ToolResult> {
    if (!this.controlNames.has(call.name)) {
      return deniedResult(`Tool ${call.name} is not available for this subagent. Available MCP controls: ${[...this.controlNames].join(", ")}.`);
    }
    if (call.name === "rea.manage" && !isReadOnlyMcpAgentTool(call) && call.args.action !== "enable") {
      return deniedResult("Only the parent can change REA settings. Request the change via main.send.");
    }
    if (!isReadOnlyMcpAgentTool(call)) {
      const permitted = await this.permitted(call, { level: "confirm", reason: `${call.name} changes MCP server connections or this subagent's MCP selection` });
      if (!permitted) return deniedResult(`Denied by the session permission policy: ${call.name}. Continue with already active tools or report the gap.`);
    }
    const result = await runMcpAgentTool(this.scoped, call, { signal: options.signal });
    const output = mcpAgentOutput(call, result);
    return { ...result, output, ...(result.ok ? {} : { exitCode: result.exitCode ?? 1 }) };
  }

  private async runTarget(name: string, args: Record<string, unknown>, options: ToolRunOptions): Promise<ToolResult> {
    const tool = this.scoped.getTool(name);
    if (!tool) return deniedResult(this.scoped.unavailableToolMessage(name));
    if (this.readOnlyTargets && !tool.readOnly) {
      return deniedResult(`This subagent is read-only: mutating MCP tool ${tool.canonicalName} cannot run here. Report the exact call for the parent agent to execute.`);
    }
    const claimed = this.claimedPaths(tool, args);
    await this.claimStep(claimed, "check");
    const refusal = await this.approvalRefusal(tool.canonicalName, args);
    if (refusal) return refusal;
    const note = await this.claimStep(claimed, "grant");
    const work = () => this.scoped.callTool(tool.canonicalName, args, {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onOutput ? { onProgress: (message: string) => options.onOutput?.(message, "stdout") } : {}),
    });
    const commands = claimed.length ? this.options.claims?.commands : undefined;
    const outcome = commands ? await commands.run(tool.canonicalName, "mcp", work, options.signal) : { result: await work() };
    return [note, outcome.note].reduce(withNote, outcome.result);
  }

  private claimedPaths(tool: McpToolMetadata, args: Record<string, unknown>): string[] {
    const { claims } = this.options;
    if (!claims || tool.readOnly) return [];
    const base = this.scoped.serverCwd(tool.serverName);
    return pathArguments(args).flatMap((value) => {
      if (!isAbsolute(value) && !base.known) {
        throw new Error(`Write denied: relative path "${value}" cannot be verified because MCP server "${tool.serverName}" has an unknown working directory. Pass an absolute path.`);
      }
      const resolved = isAbsolute(value) ? value : resolve(base.known ? base.cwd : ".", value);
      return claimTarget(claims.workspace, resolved) ?? [];
    });
  }

  private async claimStep(paths: readonly string[], step: "check" | "grant"): Promise<string | undefined> {
    const { claims } = this.options;
    if (!claims || !paths.length) return undefined;
    const decision = await claims[step](paths, "mcp");
    if (!decision.ok) throw new Error(decision.reason);
    return decision.note;
  }

  private async approvalRefusal(name: string, args: Record<string, unknown>): Promise<ToolResult | undefined> {
    const decision = this.scoped.classify(name);
    if (decision?.level !== "confirm" || await this.permitted({ name, args }, decision)) return undefined;
    return deniedResult(`Denied by the session permission policy: ${name} — ${decision.reason}.`);
  }

  private async permitted(call: ToolCall, decision: RiskDecision): Promise<boolean> {
    if (!this.options.authorize) return true;
    return this.options.authorize(call, decision);
  }
}

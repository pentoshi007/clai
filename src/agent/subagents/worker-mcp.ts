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
import type { SubagentToolAuthorizer } from "./types.js";

const FULL_CONTROL_NAMES = [
  "rea.manage", "mcp.list", "mcp.tools", "mcp.call", "mcp.enable", "mcp.connect", "mcp.search",
] as const;

const RESEARCH_CONTROL_NAMES = ["mcp.list", "mcp.tools", "mcp.call", "mcp.enable", "mcp.search"] as const;

export interface SubagentMcpOptions {
  readonly mode: "research" | "implement";
  readonly role?: HackerSubagentRole | undefined;
  readonly authorize?: SubagentToolAuthorizer | undefined;
  readonly scopeGuard?: HackerScopeGuard | undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const deniedResult = (output: string): ToolResult => ({ ok: false, exitCode: 1, output });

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
    const decision = this.scoped.classify(tool.canonicalName);
    if (decision?.level === "confirm") {
      const targetCall: ToolCall = { name: tool.canonicalName, args };
      if (!(await this.permitted(targetCall, decision))) {
        return deniedResult(`Denied by the session permission policy: ${tool.canonicalName} — ${decision.reason}.`);
      }
    }
    return this.scoped.callTool(tool.canonicalName, args, {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onOutput ? { onProgress: (message: string) => options.onOutput?.(message, "stdout") } : {}),
    });
  }

  private async permitted(call: ToolCall, decision: RiskDecision): Promise<boolean> {
    if (!this.options.authorize) return true;
    return this.options.authorize(call, decision);
  }
}

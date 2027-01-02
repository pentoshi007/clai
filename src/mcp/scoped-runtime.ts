import { fromWireName } from "../llm/tool-protocol.js";
import { canManageRea } from "../rea/runtime.js";
import { REA_SERVER, reaActivationHint } from "../rea/workflow.js";
import type { ToolResult } from "../types.js";
import { catalogSignature, type McpToolQuery } from "./catalog.js";
import type { McpPromptCatalog, McpPromptOptions } from "./prompt-catalog.js";
import { renderPromptCatalog } from "./prompt-catalog.js";
import { compactDescription } from "./schema-compact.js";
import {
  activeTools,
  errorText,
  mcpSelectionLabel,
  selectsAllMcpServers,
  serverSelected,
  type McpAgentMode,
  type McpRuntime,
  type McpRuntimeSelection,
  type McpRuntimeState,
  type McpView,
} from "./runtime.js";
import type { McpRequestOptions, McpToolMetadata } from "./types.js";

export type McpCallGuard = (tool: McpToolMetadata, args: Record<string, unknown>) => Promise<void>;

export class McpScopedRuntime {
  private selection: McpRuntimeSelection;
  private cachedBase?: McpRuntimeState;
  private cachedSelection?: McpRuntimeSelection;
  private cachedState?: McpRuntimeState;

  constructor(
    private readonly host: McpRuntime,
    initialSelection?: McpRuntimeSelection,
    private readonly beforeCall?: McpCallGuard,
    private readonly readOnlyTargets = false,
  ) {
    this.selection = initialSelection ?? host.getState().selection;
  }

  mcpView(): McpView {
    return { snapshot: this.host.getState().snapshot, selection: this.selection };
  }

  getState(): McpRuntimeState {
    const base = this.host.getState();
    if (this.cachedBase === base && this.cachedSelection === this.selection && this.cachedState) return this.cachedState;
    const tools = activeTools(base.snapshot, this.selection).filter(tool => !this.readOnlyTargets || tool.readOnly);
    const state: McpRuntimeState = Object.freeze({
      ...base,
      selection: this.selection,
      activeToolCount: tools.length,
      catalogSignature: catalogSignature(tools, JSON.stringify(this.selection)),
    });
    this.cachedBase = base;
    this.cachedSelection = this.selection;
    this.cachedState = state;
    return state;
  }

  selectAll(): McpRuntimeState {
    this.selection = { mode: "all" };
    return this.getState();
  }

  selectOff(): McpRuntimeState {
    this.selection = { mode: "off" };
    return this.getState();
  }

  selectServers(serverNames: readonly string[]): McpRuntimeState {
    const unique = [...new Set(serverNames)];
    this.selection = unique.length ? { mode: "servers", serverNames: unique } : { mode: "all" };
    return this.getState();
  }

  getTool(name: string, options: { includeUnselected?: boolean } = {}): McpToolMetadata | undefined {
    return this.host.getToolInView(this.mcpView(), name, options);
  }

  currentTool(name: string): McpToolMetadata | undefined {
    return this.host.currentToolInView(this.mcpView(), name);
  }

  toolNames(): string[] {
    return activeTools(this.host.getState().snapshot, this.selection).filter(tool => !this.readOnlyTargets || tool.readOnly).map(tool => tool.canonicalName);
  }

  canonicalizeToolName(name: string): string {
    return this.getTool(name)?.canonicalName ?? fromWireName(name) ?? name;
  }

  unavailableToolMessage(name: string, readOnly = false): string {
    return this.host.unavailableToolMessageFor(this.mcpView(), name, readOnly, this.readOnlyTargets);
  }

  classify(name: string) {
    const tool = this.getTool(name);
    if (!tool) return undefined;
    if (tool.readOnly) return { level: "safe" as const, reason: `MCP server ${tool.serverName} marks ${tool.toolName} read-only` };
    return {
      level: "confirm" as const,
      reason: tool.destructive
        ? `MCP server ${tool.serverName} marks ${tool.toolName} as potentially destructive`
        : `MCP tool ${tool.canonicalName} is not marked read-only`,
    };
  }

  async callTool(name: string, args: Record<string, unknown>, options: McpRequestOptions = {}): Promise<ToolResult> {
    const tool = this.getTool(name);
    if (!tool) return { ok: false, exitCode: 1, output: this.unavailableToolMessage(name) };
    if (this.readOnlyTargets && !tool.readOnly) return { ok: false, exitCode: 1, output: `${tool.canonicalName} is unavailable to read-only workers.` };
    const denied = await this.guardCall(tool, args);
    if (denied) return denied;
    if (options.signal?.aborted) return { ok: false, exitCode: 130, output: "MCP call cancelled." };
    return this.host.callResolvedTool(tool, args, options);
  }

  private async guardCall(tool: McpToolMetadata, args: Record<string, unknown>): Promise<ToolResult | undefined> {
    if (!this.beforeCall) return undefined;
    try {
      await this.beforeCall(tool, args);
      return undefined;
    } catch (error) {
      return { ok: false, exitCode: 1, output: errorText(error) };
    }
  }

  async agentList(options: McpAgentMode = {}): Promise<ToolResult> {
    await this.host.ensureReady();
    return this.host.listServersFor(this.mcpView(), { ...options, readOnlyTargets: this.readOnlyTargets });
  }

  async agentTools(server?: string, options: McpToolQuery & McpAgentMode = {}): Promise<ToolResult> {
    await this.host.ensureReady();
    const view = this.mcpView();
    return this.host.catalogFor(server, { ...options, readOnlyTargets: this.readOnlyTargets }, view, view);
  }

  agentSearch(query: unknown, mode: McpAgentMode): ToolResult {
    return this.host.searchFor(query, { ...mode, readOnlyTargets: this.readOnlyTargets }, this.mcpView());
  }

  async agentEnable(target?: string | readonly string[], signal?: AbortSignal): Promise<ToolResult> {
    await this.host.ensureReady();
    try {
      signal?.throwIfAborted();
      if (selectsAllMcpServers(target)) {
        const state = this.selectAll();
        return { ok: true, output: this.host.enabledSummary("Enabled all live MCP servers.", state, this.readOnlyTargets), exitCode: 0 };
      }
      if (target === "off") {
        this.selectOff();
        return { ok: true, output: "MCP tools disabled for this subagent.", exitCode: 0 };
      }
      const names = typeof target === "string" ? [target] : [...new Set(target)];
      return await this.enableNamed(names, signal);
    } catch (error) {
      return { ok: false, output: errorText(error), exitCode: 1 };
    }
  }

  private async enableNamed(names: string[], signal?: AbortSignal): Promise<ToolResult> {
    const useRea = names.includes(REA_SERVER) && canManageRea(this.host.getState().snapshot);
    await this.host.prepareSelection(useRea ? names.filter((name) => name !== REA_SERVER) : names, signal);
    const connected = useRea ? await this.host.agentRea("enable", signal) : undefined;
    if (connected && !connected.ok) return connected;
    signal?.throwIfAborted();
    const state = this.selectServers(names);
    const summary = `Enabled MCP servers: ${names.join(", ")}.`;
    if (!connected) return { ok: true, output: this.host.enabledSummary(summary, state, this.readOnlyTargets), exitCode: 0 };
    return names.length === 1 ? connected : { ...connected, output: `${summary}\n${connected.output}` };
  }

  agentAdd(options: { name?: string; json?: string }): Promise<ToolResult> {
    return this.host.agentAdd(options);
  }

  agentConnect(serverName: string, signal?: AbortSignal): Promise<ToolResult> {
    return this.host.agentConnect(serverName, signal);
  }

  agentLogin(serverName: string): Promise<ToolResult> {
    return this.host.agentLogin(serverName);
  }

  async agentRea(action: string, signal?: AbortSignal): Promise<ToolResult> {
    const result = await this.host.agentRea(action, signal);
    if (result.ok && action === "enable") this.includeServer(REA_SERVER);
    return result;
  }

  private includeServer(serverName: string): void {
    if (this.selection.mode === "all") return;
    if (this.selection.mode === "servers") {
      if (!this.selection.serverNames.includes(serverName)) this.selection = { mode: "servers", serverNames: [...this.selection.serverNames, serverName] };
      return;
    }
    this.selection = { mode: "servers", serverNames: [serverName] };
  }

  serverCwd(serverName: string): { readonly known: true; readonly cwd: string } | { readonly known: false } {
    return this.host.serverCwd(serverName);
  }

  promptCatalog(options: McpPromptOptions): McpPromptCatalog {
    const view = this.mcpView();
    const tools = activeTools(view.snapshot, view.selection).filter(tool => !(options.askMode || this.readOnlyTargets) || tool.readOnly);
    const signature = catalogSignature(tools, JSON.stringify(view.selection));
    const scoped = { ...options, subagent: true };
    return renderPromptCatalog(view.snapshot, tools, mcpSelectionLabel(view.selection), signature, scoped, this.notices(view, scoped));
  }

  promptContext(options: McpPromptOptions): string {
    return this.promptCatalog(options).context;
  }

  private notices(view: McpView, options: McpPromptOptions): string[] {
    const notices: string[] = [];
    const reaReady = view.snapshot.statuses.some((entry) => entry.name === REA_SERVER && entry.status === "ready");
    if (canManageRea(view.snapshot) && !(reaReady && serverSelected(view.selection, REA_SERVER))) {
      const hint = this.readOnlyTargets
        ? `Enable it for this worker with mcp.enable ${JSON.stringify({ server: REA_SERVER })}.`
        : reaActivationHint(options.askMode || options.planMode);
      notices.push(`${REA_SERVER} starts on demand. ${hint}`);
    }
    if (view.snapshot.invalid.length) {
      const invalid = view.snapshot.invalid.map((entry) => `${entry.name} (${entry.errors.join("; ")})`);
      notices.push(compactDescription(`Invalid configured servers: ${invalid.join(", ")}`, 500));
    }
    const error = this.host.getState().error;
    if (error) notices.push(`Runtime warning: ${compactDescription(error, 500)}`);
    return notices;
  }
}

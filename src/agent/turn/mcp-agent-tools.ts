import type { ToolCall, ToolResult } from "../../types.js";
import { selectsAllMcpServers, type McpRuntime } from "../../mcp/runtime.js";
import type { SingleToolResult } from "./contracts.js";
import { formatToolContext, saveToolOutput } from "../tool-output-formatting.js";
import { canManageRea } from "../../rea/runtime.js";
import { reaConnection } from "../../rea/connection.js";
import { REA_SERVER } from "../../rea/workflow.js";
import { mcpCodeEnabled } from "../../tools/definitions/mcp-code.js";

function codeRestriction(mode: { askMode?: boolean; planMode?: boolean }) {
  if (!mcpCodeEnabled()) return "MCP Code Mode is disabled. Use mcp.call.";
  if (mode.askMode || mode.planMode) return "MCP Code Mode requires agent mode.";
}

export interface McpAgentToolPorts {
  readonly askMode: boolean;
  readonly planMode?: boolean;
  readonly signal?: AbortSignal | undefined;
  readonly showCall: (toolEventId: string, call: ToolCall) => void;
  readonly writeOutput: (toolEventId: string, chunk: string) => void;
  readonly emitResult: (
    toolEventId: string,
    result: ToolResult,
    contextOutput: string,
    artifactPath?: string,
  ) => void;
  readonly confirm: (call: ToolCall) => Promise<boolean>;
  readonly recordAttempt: (call: ToolCall, ok: boolean, output: string) => void;
}

export const mcpAgentToolTarget = (
  args: Record<string, unknown>,
): string | readonly string[] | undefined => {
  if (Array.isArray(args.servers)) {
    return args.servers.filter(
      (entry): entry is string => typeof entry === "string",
    );
  }
  if (typeof args.server === "string") return args.server;
  return undefined;
};

function catalogQuery(args: ToolCall["args"]) {
  const names: unknown = args.names;
  if (names !== undefined && (!Array.isArray(names) || !names.every((name): name is string => typeof name === "string"))) return;
  return {
    ...(names ? { names } : {}),
    ...(typeof args.namesOnly === "boolean" ? { namesOnly: args.namesOnly } : {}),
    ...(typeof args.query === "string" ? { query: args.query } : {}),
    ...(typeof args.cursor === "string" ? { cursor: args.cursor } : {}),
    ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
  };
}

export type McpAgentToolRuntime = Pick<
  McpRuntime,
  | "agentList"
  | "agentSearch"
  | "agentEnable"
  | "agentTools"
  | "agentAdd"
  | "agentConnect"
  | "agentLogin"
  | "agentRea"
  | "currentTool"
  | "callTool"
>;

export const runMcpAgentTool = async (
  mcp: McpAgentToolRuntime,
  call: ToolCall,
  options: { readonly askMode?: boolean; readonly planMode?: boolean; readonly signal?: AbortSignal | undefined } = {},
): Promise<ToolResult> => {
  const { name, args } = call;
  const { signal, ...mode } = options;
  if (name === "mcp.execute") {
    const reason = codeRestriction(mode);
    if (reason) return { ok: false, output: reason, exitCode: 1 };
    const { executeMcpCode } = await import("../../mcp/code-mode.js");
    return executeMcpCode(mcp, args.code, signal);
  }
  if (name === "mcp.list") return mcp.agentList(mode);
  if (name === "mcp.search") return mcp.agentSearch(args.query, mode);
  if (name === "mcp.enable") return mcp.agentEnable(mcpAgentToolTarget(args), signal);
  if (name === "mcp.tools") {
    const server = typeof args.server === "string" ? args.server : undefined;
    const filters = catalogQuery(args);
    if (!filters) return { ok: false, output: "mcp.tools names must be an array of exact tool names.", exitCode: 1 };
    return mcp.agentTools(server, { ...filters, ...mode });
  }
  return configureServer(mcp, call, signal);
};

function configureServer(mcp: McpAgentToolRuntime, { name, args }: ToolCall, signal?: AbortSignal): Promise<ToolResult> {
  if (name === "rea.manage") {
    const action = typeof args.action === "string" ? args.action : "status";
    return mcp.agentRea(action, signal);
  }
  if (name === "mcp.add") {
    return mcp.agentAdd({
      ...(typeof args.name === "string" ? { name: args.name } : {}),
      ...(typeof args.json === "string" ? { json: args.json } : {}),
    });
  }
  const server = typeof args.server === "string" ? args.server : "";
  if (name === "mcp.connect") return mcp.agentConnect(server, signal);
  return mcp.agentLogin(server);
}

export const mcpAgentOutput = (call: ToolCall, result: ToolResult): string => {
  const text = result.output.trim();
  if (text.length > 0) return text;
  return result.ok
    ? `${call.name} completed successfully with no textual output.`
    : `${call.name} failed with no textual output (exit ${result.exitCode ?? 1}).`;
};

export const isReadOnlyMcpAgentTool = (call: ToolCall): boolean =>
  call.name === "mcp.list" || call.name === "mcp.tools" || call.name === "mcp.search" ||
  (call.name === "rea.manage" && (call.args.action === "status" || call.args.action === "guide" || call.args.action === undefined));

async function selectsManagedRea(runtime: McpRuntime, target: ReturnType<typeof mcpAgentToolTarget>): Promise<boolean> {
  const all = selectsAllMcpServers(target);
  const named = typeof target === "string" ? target === REA_SERVER : target?.includes(REA_SERVER);
  if (!all && !named) return false;
  if (!canManageRea((await runtime.ensureReady()).snapshot)) return false;
  if (named) return true;
  const { server, selected } = reaConnection(runtime);
  return server?.status === "ready" && !selected;
}

async function startsBuiltin(runtime: McpRuntime, call: ToolCall): Promise<boolean> {
  if (call.name !== "mcp.enable" && call.name !== "mcp.connect") return false;
  const target = call.name === "mcp.connect" ? call.args.server : mcpAgentToolTarget(call.args);
  const names = Array.isArray(target) ? target : [target];
  const { snapshot } = await runtime.ensureReady();
  if (snapshot.available?.some((server) => names.includes(server.name))) return true;
  return call.name === "mcp.connect" && snapshot.statuses.some((server) =>
    server.source.kind === "clai-builtin" && names.includes(server.name));
}

async function planningRestriction(runtime: McpRuntime, call: ToolCall): Promise<string | undefined> {
  if (await startsBuiltin(runtime, call)) {
    return "Starting built-in servers requires agent mode or the user's /mcp command.";
  }
  if (call.name === "rea.manage" ||
    (call.name === "mcp.enable" && await selectsManagedRea(runtime, mcpAgentToolTarget(call.args)))) {
    return "REA installation and session changes require agent mode; use status or guide while planning.";
  }
  return undefined;
}

const failCall = (
  ports: McpAgentToolPorts,
  toolEventId: string,
  call: ToolCall,
  reason: string,
  cancelled = false,
): SingleToolResult => {
  ports.showCall(toolEventId, call);
  const result = { ok: false, output: reason, exitCode: 1 };
  const body = cancelled ? `cancelled: ${reason}` : reason;
  ports.writeOutput(toolEventId, `${body}\n`);
  ports.emitResult(toolEventId, result, reason);
  return {
    ok: false,
    call,
    result,
    contextOutput: reason,
    ...(cancelled ? { blockOrCancel: true } : {}),
  };
};

const execute = async (
  ports: McpAgentToolPorts,
  runtime: McpRuntime,
  call: ToolCall,
  toolEventId: string,
): Promise<SingleToolResult> => {
  if (!isReadOnlyMcpAgentTool(call)) {
    const restriction = call.name === "mcp.execute" && codeRestriction(ports);
    if (restriction) return failCall(ports, toolEventId, call, restriction);
    if (ports.askMode) {
      const reason = `${call.name} is not available in ask mode because it changes MCP session state. Switch to agent mode.`;
      return failCall(ports, toolEventId, call, reason);
    }
    const reason = ports.planMode && await planningRestriction(runtime, call);
    if (reason) return failCall(ports, toolEventId, call, reason);
    if (!(await ports.confirm(call))) return failCall(ports, toolEventId, call, "Cancelled.", true);
  }
  ports.showCall(toolEventId, call);
  const result = await runMcpAgentTool(runtime, call, {
    askMode: ports.askMode,
    ...(ports.planMode ? { planMode: true } : {}),
    signal: ports.signal,
  });
  return presentResult(ports, toolEventId, call, result);
};

const presentResult = async (
  ports: McpAgentToolPorts, toolEventId: string, call: ToolCall, result: ToolResult,
): Promise<SingleToolResult> => {
  const shown = mcpAgentOutput(call, result);
  const artifactPath = shown.length > 24_000 ? await saveToolOutput(call, shown) : undefined;
  const framed = { ...result, output: shown, ...(artifactPath ? { outputPath: artifactPath } : {}) };
  const contextOutput = shown.length > 24_000 ? formatToolContext(call, framed) : shown;
  ports.recordAttempt(call, result.ok, shown);
  ports.writeOutput(toolEventId, `${shown}\n`);
  ports.emitResult(toolEventId, framed, contextOutput, artifactPath);
  return {
    ok: result.ok,
    call,
    result: framed,
    contextOutput,
  };
};

export const createMcpAgentToolExecutor =
  (ports: McpAgentToolPorts) =>
  (
    runtime: McpRuntime,
    call: ToolCall,
    toolEventId: string,
  ): Promise<SingleToolResult> =>
    execute(ports, runtime, call, toolEventId);

export const createMcpAgentCallFailure =
  (ports: McpAgentToolPorts) =>
  (
    toolEventId: string,
    call: ToolCall,
    reason: string,
    cancelled = false,
  ): SingleToolResult =>
    failCall(ports, toolEventId, call, reason, cancelled);

import type { ChatMessage, NativeToolCall } from "../../types.js";
import { latestKeyedBlock, MCP_CONTEXT_PREFIX, MCP_SCHEMAS_PREFIX, upsertKeyed } from "../injected-blocks.js";
import { parseCanonicalTextToolCalls } from "../tool-history-projection.js";

const REMEMBERED_TOOLS = 8;
const REMEMBERED_SERVERS = 8;
const REMEMBERED_HISTORY_TOOLS = 12;

export interface McpUsageHistory {
  readonly servers: readonly string[];
  readonly tools: readonly string[];
}

function loadedSchemas(message: ChatMessage): boolean {
  if (message.role === "system") return message.content.startsWith(MCP_SCHEMAS_PREFIX);
  return message.name === "mcp.search" || message.content.startsWith("Tool mcp.tools result");
}

function receiptNames(message: ChatMessage): readonly string[] {
  if (message.role === "system") {
    if (message.compaction) return message.compaction.mcpTools ?? [];
    if (!message.content.startsWith(MCP_SCHEMAS_PREFIX)) return [];
    return [...message.content.matchAll(/^- (mcp\.\S+) args=/gm)].map(match => match[1]!);
  }
  if (message.role !== "tool" || message.ok === false) return [];
  if (message.mcpTools) return message.mcpTools;
  const name = /^Tool (mcp\.\S+\.\S+) result \(exit=0, ok=true\):/.exec(message.content)?.[1];
  if (name) return [name];
  if (!message.content.startsWith("Tool mcp.tools result (exit=0, ok=true):")) return [];
  return [...message.content.matchAll(/^- (mcp\.\S+) \[[^\n]+?; active\] args=/gm)].map(match => match[1]!);
}

function serverFromToolName(name: string): string | undefined {
  const match = /^mcp\.([^.\s]+)\.\S+$/.exec(name);
  return match?.[1];
}

function serversFromControlCall(call: NativeToolCall | undefined): string[] {
  if (!call) return [];
  if (call.name === "rea.manage" && call.args.action === "enable") return ["clai-rea"];
  if (call.name !== "mcp.enable" && call.name !== "mcp.connect" && call.name !== "mcp.login") return [];
  const list = Array.isArray(call.args.servers)
    ? call.args.servers.filter((item): item is string => typeof item === "string")
    : typeof call.args.server === "string"
      ? [call.args.server]
      : [];
  return list.filter(name => name && name !== "off" && name !== "all");
}

function recordCount(scores: Map<string, number>, key: string, weight: number): void {
  if (!key) return;
  scores.set(key, (scores.get(key) ?? 0) + weight);
}

function topKeys(scores: Map<string, number>, limit: number): string[] {
  return [...scores.keys()].sort((a, b) => scores.get(b)! - scores.get(a)!).slice(0, limit);
}

function succeededTool(message: ChatMessage): boolean {
  if (message.ok !== undefined) return message.ok;
  return /^Tool [^\n]+ result \(exit=[^,\n]+, ok=true\):/.test(message.content);
}

export function preferredMcpTools(messages: readonly ChatMessage[], compacting = false): string[] {
  const scores = new Map<string, number>();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "system" && /^MCP TOOL CONTEXT\n(?:Selection: off|\(cleared\))/.test(message.content)) break;
    const discovery = loadedSchemas(message);
    if (discovery && !compacting) continue;
    const weight = discovery ? 0.25 : 1;
    for (const name of receiptNames(message).slice(0, REMEMBERED_TOOLS)) recordCount(scores, name, weight);
    if (scores.size >= 32) break;
  }
  return topKeys(scores, REMEMBERED_TOOLS);
}

function recordUsedSystemMessage(
  message: ChatMessage,
  toolScores: Map<string, number>,
  serverScores: Map<string, number>,
): void {
  if (message.compaction) {
    for (const server of message.compaction.mcpServers ?? []) recordCount(serverScores, server, 1);
    for (const tool of message.compaction.mcpTools ?? []) {
      recordCount(toolScores, tool, 1);
      const server = serverFromToolName(tool);
      if (server) recordCount(serverScores, server, 1);
    }
  }
}

function recordUsedToolMessage(
  message: ChatMessage,
  call: NativeToolCall | undefined,
  toolScores: Map<string, number>,
  serverScores: Map<string, number>,
): void {
  if (!succeededTool(message) || loadedSchemas(message)) return;
  for (const server of serversFromControlCall(call)) recordCount(serverScores, server, 1);
  if (call?.name === "mcp.call" && typeof call.args.name === "string") {
    recordCount(toolScores, call.args.name, 1);
    const server = serverFromToolName(call.args.name);
    if (server) recordCount(serverScores, server, 1);
  }
  for (const tool of receiptNames(message).slice(0, REMEMBERED_HISTORY_TOOLS)) {
    recordCount(toolScores, tool, 1);
    const server = serverFromToolName(tool);
    if (server) recordCount(serverScores, server, 1);
  }
}

export function usedMcpHistory(messages: readonly ChatMessage[]): McpUsageHistory {
  const toolScores = new Map<string, number>();
  const serverScores = new Map<string, number>();
  const calls = new Map<string, NativeToolCall>();
  let textCalls: NativeToolCall[] = [];
  for (const message of messages) {
    if (message.role === "system") {
      recordUsedSystemMessage(message, toolScores, serverScores);
      continue;
    }
    if (message.role === "assistant") {
      for (const call of message.toolCalls ?? []) calls.set(call.id, call);
      textCalls = message.toolCalls?.length ? [] : parseCanonicalTextToolCalls(message.content);
      continue;
    }
    if (message.role !== "tool") continue;
    const call = message.toolCallId ? calls.get(message.toolCallId) : textCalls.shift();
    recordUsedToolMessage(message, call, toolScores, serverScores);
  }
  return {
    servers: topKeys(serverScores, REMEMBERED_SERVERS),
    tools: topKeys(toolScores, REMEMBERED_HISTORY_TOOLS),
  };
}

export function compactedMcpTools(messages: readonly ChatMessage[]) {
  const history = usedMcpHistory(messages);
  const tools = [...new Set([...preferredMcpTools(messages, true), ...history.tools])].slice(0, REMEMBERED_HISTORY_TOOLS);
  return {
    ...(tools.length ? { mcpTools: tools } : {}),
    ...(history.servers.length ? { mcpServers: history.servers } : {}),
  };
}

export function renderMcpContinuity(history: McpUsageHistory): string {
  if (!history.servers.length && !history.tools.length) return "";
  const parts = [
    history.servers.length ? `Servers: ${history.servers.join(", ")}` : "",
    history.tools.length ? `Tools: ${history.tools.join(", ")}` : "",
  ].filter(Boolean);
  return [
    "## Previously used MCP tools",
    parts.join(" | "),
    "Reuse these MCP servers/tools instead of writing custom clients; if inactive in MCP TOOL CONTEXT, run mcp.enable first.",
  ].join("\n");
}

export function restoreMcpCatalog(source: readonly ChatMessage[], target: ChatMessage[]): void {
  upsertKeyed(target, MCP_CONTEXT_PREFIX, latestKeyedBlock(source, MCP_CONTEXT_PREFIX));
}

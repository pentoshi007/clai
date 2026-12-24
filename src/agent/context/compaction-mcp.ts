import type { ChatMessage } from "../../types.js";
import { latestKeyedBlock, MCP_CONTEXT_PREFIX, MCP_SCHEMAS_PREFIX, upsertKeyed } from "../injected-blocks.js";

const REMEMBERED_TOOLS = 8;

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

export function preferredMcpTools(messages: readonly ChatMessage[], compacting = false): string[] {
  const scores = new Map<string, number>();
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role === "system" && /^MCP TOOL CONTEXT\n(?:Selection: off|\(cleared\))/.test(message.content)) break;
    const discovery = loadedSchemas(message);
    if (discovery && !compacting) continue;
    const weight = discovery ? 0.25 : 1;
    for (const name of receiptNames(message).slice(0, REMEMBERED_TOOLS)) scores.set(name, (scores.get(name) ?? 0) + weight);
    if (scores.size >= 32) break;
  }
  return [...scores.keys()].sort((a, b) => scores.get(b)! - scores.get(a)!).slice(0, REMEMBERED_TOOLS);
}

export function compactedMcpTools(messages: readonly ChatMessage[]) {
  const names = preferredMcpTools(messages, true);
  return names.length ? { mcpTools: names } : {};
}

export function restoreMcpCatalog(source: readonly ChatMessage[], target: ChatMessage[]): void {
  upsertKeyed(target, MCP_CONTEXT_PREFIX, latestKeyedBlock(source, MCP_CONTEXT_PREFIX));
}

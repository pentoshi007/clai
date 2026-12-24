import type { ProviderId, ToolDefinition } from "../types.js";
import type { toAnthropicToolMessages } from "./adapters/anthropic-tools.js";
import { toWireName } from "./tool-protocol.js";
import { mcpSearchDefinition } from "../tools/definitions/mcp-search.js";

export function supportsMcpSearch(provider: ProviderId, model: string): boolean {
  if (process.env.CLAI_MCP_NATIVE_SEARCH === "0") return false;
  if (provider === "openai") return /^gpt-(?:5\.(?:[4-9]|\d{2,})|[6-9](?:\.\d+)?)(?:-|$)/.test(model);
  return provider === "anthropic" && /^claude-(?:opus|sonnet|haiku)-(?:4[-.][5-9]|[5-9])(?:[.-]|$)/.test(model);
}

type WireItem = Record<string, unknown>;

function object(value: unknown): value is WireItem {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function definition(value: unknown): value is ToolDefinition {
  if (!object(value) || typeof value.name !== "string" || !/^mcp\.[^.]+\..+/.test(value.name)) return false;
  if (typeof value.wireName !== "string" || !/^mcp_[a-zA-Z0-9_-]{1,60}$/.test(value.wireName)) return false;
  return typeof value.description === "string" && object(value.parameters) && value.parameters.type === "object" && object(value.parameters.properties);
}

function searchOutput(content: unknown): ToolDefinition[] {
  if (typeof content !== "string" || content.length > 24_000) return [];
  try {
    const parsed: unknown = JSON.parse(content);
    return Array.isArray(parsed) && parsed.length <= 6 && parsed.every(definition) ? parsed : [];
  } catch {
    return [];
  }
}

export function searchCall(item: WireItem): WireItem | undefined {
  if (item.type !== "tool_search_call" || item.execution !== "client") return;
  if (typeof item.call_id !== "string" || !item.call_id.trim() || !object(item.arguments)) return;
  return { ...item, type: "function_call", name: mcpSearchDefinition.wireName, arguments: JSON.stringify(item.arguments) };
}

function responsesSearchCall(item: WireItem): WireItem {
  let args: unknown = {};
  if (typeof item.arguments === "string") {
    try { args = JSON.parse(item.arguments); } catch { args = {}; }
  }
  return {
    type: "tool_search_call", execution: "client", call_id: item.call_id,
    status: "completed", arguments: object(args) ? args : {},
  };
}

class LoadedFunctions {
  readonly definitions = new Map<string, ToolDefinition>();
  private readonly aliases = new Map<string, string>();
  private readonly pending = new Set<string>();

  call(item: WireItem, id: unknown): boolean {
    if (typeof item.name !== "string" || typeof id !== "string") return false;
    if (item.name === mcpSearchDefinition.wireName) {
      this.pending.add(id);
      return true;
    }
    item.name = this.aliases.get(item.name) ?? item.name;
    return false;
  }

  result(id: unknown, content: unknown): ToolDefinition[] | undefined {
    if (typeof id !== "string" || !this.pending.delete(id)) return;
    const loaded = searchOutput(content);
    for (const tool of loaded) {
      this.definitions.set(tool.wireName, tool);
      this.aliases.set(toWireName(tool.name), tool.wireName);
    }
    return loaded;
  }
}

export function applyResponsesSearch(input: WireItem[], tools: WireItem[] | undefined): void {
  if (!tools) return;
  const index = tools.findIndex(tool => tool.name === mcpSearchDefinition.wireName);
  if (index < 0) return;
  const { description, parameters } = mcpSearchDefinition;
  tools[index] = { type: "tool_search", execution: "client", description, parameters };
  const loaded = new LoadedFunctions();
  for (const [position, item] of input.entries()) {
    if (item.type === "function_call" && loaded.call(item, item.call_id)) input[position] = responsesSearchCall(item);
    if (item.type !== "function_call_output") continue;
    const definitions = loaded.result(item.call_id, item.output);
    if (!definitions) continue;
    input[position] = {
      type: "tool_search_output", execution: "client", call_id: item.call_id, status: "completed",
      tools: definitions.map(tool => ({
        type: "function", name: tool.wireName, description: tool.description,
        parameters: tool.parameters, defer_loading: true, strict: false,
      })),
    };
  }
}

export function applyAnthropicSearch(
  messages: ReturnType<typeof toAnthropicToolMessages>, tools: readonly ToolDefinition[], prefixLength: number,
) {
  if (!tools.some(tool => tool.name === mcpSearchDefinition.name)) return;
  const loaded = new LoadedFunctions();
  for (const [index, { content }] of messages.entries()) {
    if (typeof content === "string") continue;
    for (const block of content) {
      if (block.type === "tool_use") loaded.call(block, block.id);
      if (index >= prefixLength || block.type !== "tool_result" || block.is_error) continue;
      const definitions = loaded.result(block.tool_use_id, block.content);
      if (!definitions?.length) continue;
      block.content = definitions.map(tool => ({ type: "tool_reference", tool_name: tool.wireName }));
    }
  }
  return loaded.definitions;
}

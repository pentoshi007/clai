import type { ToolDefinition } from "../types.js";
import { isCanonicalToolName } from "../mcp/names.js";
import { toSnakeWireName, toWireName } from "../llm/tool-protocol.js";
import { byName, knownDefinitions } from "./definitions/selection.js";
import { USER_ASK_TOOL_NAME } from "./user-ask.js";
import { FINDING_TOOL_NAMES } from "./definitions/findings.js";
import { TURN_END_TOOL_NAME } from "../agent/turn-end.js";
export { TURN_END_TOOL_NAME };
export { TOOL_DEFINITIONS } from "./definitions/aggregate.js";
export {
  getCompactToolDefinitions,
  getToolDefinitions,
} from "./definitions/selection.js";

export const PLAN_TOOL_NAMES = new Set([
  "plan.clear",
  "plan.create",
  "plan.update",
  "task.add",
  "task.move",
  "task.update",
]);

export const RESPONDER_TOOL_NAMES = new Set(["job.read"]);

export const RUNNER_META_TOOL_NAMES = new Set([
  ...PLAN_TOOL_NAMES,
  ...RESPONDER_TOOL_NAMES,
  USER_ASK_TOOL_NAME,
]);

export const MCP_CONTROL_TOOL_NAMES = new Set([
  "rea.manage",
  "mcp.list",
  "mcp.tools",
  "mcp.enable",
  "mcp.connect",
  "mcp.login",
  "mcp.add",
  "mcp.execute",
  "mcp.search",
]);

export function isMcpInvocation(name: string): boolean {
  return isCanonicalToolName(name) && !MCP_CONTROL_TOOL_NAMES.has(name);
}

export const MCP_AGENT_TOOL_NAMES = new Set([
  ...MCP_CONTROL_TOOL_NAMES,
  "mcp.call",
]);

export function mcpAgentToolNames(askMode: boolean): string[] {
  const readOnly = ["rea.manage", "mcp.list", "mcp.tools", "mcp.call"];
  return askMode
    ? readOnly
    : [...readOnly, "mcp.enable", "mcp.connect", "mcp.login", "mcp.add"];
}

export const NON_REGISTRY_TOOL_NAMES = new Set([
  ...RUNNER_META_TOOL_NAMES,
  ...FINDING_TOOL_NAMES,
  ...MCP_AGENT_TOOL_NAMES,
  TURN_END_TOOL_NAME,
  "agent.handoff",
  "loop.reset",
]);

export function assertDefinitionRegistryConsistency(registryKeys: string[]): void {
  const reg = new Set(registryKeys);
  const wires = new Set<string>();
  for (const d of knownDefinitions) {
    if (wires.has(d.wireName)) {
      throw new Error(`Duplicate wire name: ${d.wireName}`);
    }
    wires.add(d.wireName);
    if (!NON_REGISTRY_TOOL_NAMES.has(d.name) && !reg.has(d.name)) {
      throw new Error(`Definition "${d.name}" has no toolRegistry handler (and is not a meta tool)`);
    }
  }
  for (const key of registryKeys) {
    if (!byName.has(key)) {
      throw new Error(`toolRegistry key "${key}" has no ToolDefinition`);
    }
  }
}

const byWire = new Map<string, ToolDefinition>();
for (const d of knownDefinitions) {
  byWire.set(d.wireName, d);
  const snake = toSnakeWireName(d.name);
  if (snake !== d.wireName) byWire.set(snake, d);
}

export function getToolDefinition(name: string): ToolDefinition | undefined {
  return byName.get(name) ?? byWire.get(name);
}

export function wireNameFor(canonical: string): string {
  return byName.get(canonical)?.wireName ?? toWireName(canonical);
}

export function canonicalNameFor(wire: string): string | undefined {
  return byWire.get(wire)?.name;
}

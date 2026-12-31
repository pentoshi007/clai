import type { ToolDefinition } from "../../types.js";
import type { Identity } from "../../identity.js";

const TERMINAL_START_DEVELOPER =
  'Owned SSH/Python/interactive REPL. Read until prompt before input. Output after ≤1000ms. Finite work: shell.exec; unattended services: shell.exec background:"always".';

const MCP_ENABLE_DEVELOPER =
  'Select MCP tools for this session. Pass server or servers by name. Built-ins (chrome, firefox, and configured local servers) start on demand and may download verified dependencies. Use "all" for already live servers or "off" to disable. Never edits configuration.';

export function hackerToolDescription(tool: ToolDefinition): ToolDefinition {
  if (tool.name === "shell.exec") {
    const { parentTaskId: _parent, ...properties } = tool.parameters.properties ?? {};
    return { ...tool, parameters: { ...tool.parameters, properties } };
  }
  if (tool.name === "job.read") return { ...tool, description: tool.description.replace("plan-independent and ", "") };
  if (tool.name === "mcp.call") return { ...tool, description: "Call an active MCP tool by exact dotted name and matching arguments. Normal confirmation policy applies." };
  return tool;
}

export function applyIdentityToolDescriptions(
  tools: ToolDefinition[],
  identity: Identity,
): ToolDefinition[] {
  if (identity === "hacker") return tools.map(hackerToolDescription);
  return tools.map((tool) => {
    switch (tool.name) {
      case "terminal.start":
        return { ...tool, description: TERMINAL_START_DEVELOPER };
      case "mcp.enable":
        return { ...tool, description: MCP_ENABLE_DEVELOPER };
      default:
        return tool;
    }
  });
}

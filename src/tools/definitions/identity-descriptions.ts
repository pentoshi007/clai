import type { ToolDefinition } from "../../types.js";
import type { Identity } from "../../identity.js";

const TERMINAL_START_DEVELOPER =
  'Owned SSH/Python/interactive REPL. Read until prompt before input. Output after ≤1000ms. Finite work: shell.exec; unattended services: shell.exec background:"always".';

const INSECURE_TLS_DEVELOPER =
  "Skip TLS cert/hostname verification (https://localhost, self-signed dev servers). Evidence notes verification was disabled.";

const MCP_ENABLE_DEVELOPER =
  'Select MCP tools for this session. Pass server or servers by name. Built-ins (chrome, firefox, and configured local servers) start on demand and may download verified dependencies. Use "all" for already live servers or "off" to disable. Never edits configuration.';

function withInsecureTlsDescription(tool: ToolDefinition): ToolDefinition {
  const insecureTls = tool.parameters.properties.insecureTls;
  if (typeof insecureTls !== "object" || insecureTls === null) return tool;
  return {
    ...tool,
    parameters: {
      ...tool.parameters,
      properties: {
        ...tool.parameters.properties,
        insecureTls: { ...insecureTls, description: INSECURE_TLS_DEVELOPER },
      },
    },
  };
}

export function applyIdentityToolDescriptions(
  tools: ToolDefinition[],
  identity: Identity,
): ToolDefinition[] {
  if (identity !== "developer") return tools;
  return tools.map((tool) => {
    switch (tool.name) {
      case "terminal.start":
        return { ...tool, description: TERMINAL_START_DEVELOPER };
      case "mcp.enable":
        return { ...tool, description: MCP_ENABLE_DEVELOPER };
      case "http.fetch":
        return withInsecureTlsDescription(tool);
      default:
        return tool;
    }
  });
}

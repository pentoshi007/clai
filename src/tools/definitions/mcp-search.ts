import { def } from "./define.js";

export const mcpSearchDefinition = def(
  "mcp.search",
  "Load callable functions for active MCP tools by exact dotted name or capability. Includes prerequisites. Use mcp.tools for full details, inactive servers or no results. Keep using mcp.call when you already know the schema.",
  {
    type: "object",
    properties: { query: { type: "string", minLength: 1, maxLength: 500 } },
    required: ["query"],
    additionalProperties: false,
  },
  { readOnly: true, askMode: true },
);

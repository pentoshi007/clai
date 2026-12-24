import { def } from "./define.js";

export const mcpCodeEnabled = () => process.env.CLAI_MCP_CODE_MODE === "1";

export const mcpCodeDefinition = def(
  "mcp.execute",
  `Chain 1–8 active read-only MCP calls on ONE server, returning only selected data. Restricted JS: const x = await call("mcp.server.list", {}); const y = await call("mcp.server.get", {id:x.items[0].id}); return {name:y.name, ids:pluck(x.items,"id")}; JSON literals, property/index reads, array length and pluck only. No other JS, REA, host access or mutations.`,
  {
    type: "object",
    properties: { code: { type: "string", maxLength: 8000 } },
    required: ["code"],
    additionalProperties: false,
  },
);

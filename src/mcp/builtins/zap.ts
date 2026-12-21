import { computeConfigSignature } from "../discovery.js";
import type { McpServerDefinition } from "../types.js";

const endpoint = "https://localhost:8282";

export function zapDefinition(env: Readonly<Record<string, string | undefined>>): McpServerDefinition {
  const key = env.ZAP_MCP_KEY?.trim() || env.ZAP_MCP_SECURITY_KEY?.trim();
  const config = {
    transport: "http", url: env.ZAP_MCP_URL?.trim() || endpoint,
    headers: { Authorization: key ?? "" }, auth: { kind: "none" }, connectTimeoutMs: 15_000,
  } as const;
  const toolSelection = "all" as const;
  return {
    name: "zap", config, toolSelection, disabled: false, secretValues: key ? [key] : [],
    signature: computeConfigSignature(config, toolSelection),
    source: { kind: "clai-builtin", path: "ZAP · full local ZAP tools · ZAP_MCP_KEY", rank: Number.MAX_SAFE_INTEGER },
  };
}

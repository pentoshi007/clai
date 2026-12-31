import type { ToolDefinition } from "../../types.js";
import { TOOL_DEFINITIONS } from "./aggregate.js";
import { mcpCodeDefinition, mcpCodeEnabled } from "./mcp-code.js";
import { mcpSearchDefinition } from "./mcp-search.js";

import { FINDING_TOOLS } from "./findings.js";

export const knownDefinitions = [...TOOL_DEFINITIONS, mcpCodeDefinition, mcpSearchDefinition, ...FINDING_TOOLS];
export const byName = new Map(knownDefinitions.map(d => [d.name, d]));

export function getToolDefinitions(filter?: {
  askMode?: boolean;
  names?: string[];
  compact?: boolean;
}): ToolDefinition[] {
  let defs = mcpCodeEnabled() ? [...TOOL_DEFINITIONS, mcpCodeDefinition] : TOOL_DEFINITIONS;
  if (filter?.askMode) {
    defs = defs.filter((d) => d.askMode);
  }
  if (filter?.names) {
    const allow = new Set(filter.names);
    defs = defs.filter((d) => allow.has(d.name));
  }
  return defs.map((d) => ({ ...d }));
}

export function getCompactToolDefinitions(): ToolDefinition[] {
  return getToolDefinitions({ compact: true });
}

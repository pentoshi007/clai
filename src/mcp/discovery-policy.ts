import { canonicalToolName } from "./names.js";
import type { McpDiscoveryPolicy, McpToolMetadata } from "./types.js";

function nameList(value: unknown, field: string, errors: string[]): string[] {
  if (!Array.isArray(value) || !value.every((name): name is string => typeof name === "string" && !!name.trim())) {
    errors.push(`${field} must be a list of nonempty tool names`);
    return [];
  }
  return [...new Set(value.map(name => name.trim()))];
}

export function discoveryPolicy(entry: Record<string, unknown>, errors: string[]): McpDiscoveryPolicy | undefined {
  const { alwaysLoad, prerequisites } = entry;
  if (alwaysLoad === undefined && prerequisites === undefined) return;
  const pins = typeof alwaysLoad === "boolean" || alwaysLoad === undefined ? alwaysLoad ?? false : nameList(alwaysLoad, "alwaysLoad", errors);
  if (prerequisites === undefined) return { alwaysLoad: pins, prerequisites: {} };
  if (!prerequisites || typeof prerequisites !== "object" || Array.isArray(prerequisites)) {
    errors.push("prerequisites must map each tool to a list of prerequisite names");
    return;
  }
  const entries = Object.entries(prerequisites).map(([name, value]) => [name, nameList(value, `prerequisites.${name}`, errors)]);
  return { alwaysLoad: pins, prerequisites: Object.fromEntries(entries) };
}

function inferredNames(description: string): string[] {
  const names = new Set<string>();
  const patterns = [
    /\b(?:requires?|prerequisite:)\s+(?:calling\s+)?[`'"]?([\w.-]+)/gi,
    /\b(?:use|call|run)\s+[`'"]?([\w.-]+)[`'"]?(?:\(\))?\s+(?:first|beforehand|before\s+this)\b/gi,
  ];
  for (const pattern of patterns) {
    for (const match of description.matchAll(pattern)) names.add(match[1]!.replace(/\.$/, ""));
  }
  return [...names];
}

export function applyDiscoveryPolicy(tools: McpToolMetadata[], policy: McpDiscoveryPolicy | undefined): McpToolMetadata[] {
  const available = new Set(tools.map(tool => tool.toolName));
  const pins = policy?.alwaysLoad;
  return tools.map(tool => {
    const pinned = pins === true || (Array.isArray(pins) && pins.includes(tool.toolName));
    const declared = policy?.prerequisites;
    const names = declared && Object.hasOwn(declared, tool.toolName) ? declared[tool.toolName]! : inferredNames(tool.description);
    const prerequisites = names.filter(name => name !== tool.toolName && available.has(name))
      .map(name => canonicalToolName(tool.serverName, name));
    if (!pinned && !prerequisites.length) return tool;
    return { ...tool, pinned, prerequisites };
  });
}

export function withPrerequisites(
  targets: readonly McpToolMetadata[], tools: readonly McpToolMetadata[], limit = Infinity,
): McpToolMetadata[] {
  const available = new Map(tools.map(tool => [tool.canonicalName, tool]));
  const selected = new Set<McpToolMetadata>();
  const include = (tool: McpToolMetadata, depth: number) => {
    if (selected.size >= limit || selected.has(tool)) return;
    selected.add(tool);
    if (depth === 4) return;
    for (const name of tool.prerequisites ?? []) {
      const dependency = available.get(name);
      if (dependency) include(dependency, depth + 1);
    }
  };
  for (const tool of targets) {
    include(tool, 0);
    if (selected.size >= limit) break;
  }
  return [...selected];
}

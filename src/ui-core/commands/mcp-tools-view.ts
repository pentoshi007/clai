import type { McpToolMetadata } from "../../mcp/types.js";
import type { AppServices } from "../bootstrap/composition-root.js";
import type { PickerOption } from "../rendering/picker-filter.js";
import { SHORT_DESCRIPTION_LINES } from "../rendering/picker-layout.js";
import { countLabel } from "./mcp-connect.js";

interface ToolKind {
  readonly group: string;
  readonly icon: string;
  readonly tone: PickerOption["tone"];
  readonly matches: (tool: McpToolMetadata) => boolean;
}

const TOOL_KINDS: readonly ToolKind[] = [
  { group: "Read only", icon: "○", tone: "success", matches: (tool) => tool.readOnly },
  { group: "Makes changes · asks first", icon: "●", tone: "warn", matches: (tool) => !tool.destructive },
  { group: "Destructive · asks first", icon: "▲", tone: "error", matches: () => true },
];

function firstParagraph(text: string): string {
  return text.trim().split(/\n\s*\n/, 1)[0]!.replace(/\s+/g, " ");
}

function parameterLines(tool: McpToolMetadata): string[] {
  const required = new Set(tool.inputSchema.required ?? []);
  return Object.entries(tool.inputSchema.properties ?? {}).map(([name, schema]) => {
    const { type, description } = (schema ?? {}) as { type?: unknown; description?: unknown };
    const kind = [typeof type === "string" ? type : undefined, required.has(name) ? "required" : "optional"].filter(Boolean).join(", ");
    return `- ${name} (${kind})${typeof description === "string" ? `: ${description.trim()}` : ""}`;
  });
}

export function toolDetails(tool: McpToolMetadata): string {
  const kind = TOOL_KINDS.find(({ matches }) => matches(tool))!;
  const parameters = parameterLines(tool);
  return [
    `Name: ${tool.canonicalName}`,
    `Access: ${kind.group}`,
    "",
    tool.description.trim() || "The server provides no description.",
    "",
    parameters.length ? "Inputs:" : "Inputs: none",
    ...parameters,
  ].join("\n");
}

export function toolOptions(tools: readonly McpToolMetadata[]): PickerOption[] {
  return TOOL_KINDS.flatMap((kind, index) => tools
    .filter((tool) => TOOL_KINDS.findIndex(({ matches }) => matches(tool)) === index)
    .map((tool) => ({
      value: tool.canonicalName,
      label: tool.title ? `${tool.toolName} · ${tool.title}` : tool.toolName,
      description: firstParagraph(tool.description),
      fullText: tool.description,
      group: kind.group,
      icon: kind.icon,
      tone: kind.tone,
    })));
}

export function openToolBrowser(services: AppServices, serverName: string): boolean {
  const tools = services.mcp.getState().snapshot.tools.filter((tool) => tool.serverName === serverName);
  if (!tools.length) return false;
  return services.overlay.openPicker({
    title: `${serverName} · ${countLabel(tools.length, "tool")}`,
    twoLine: true, searchDescription: true, descriptionLines: SHORT_DESCRIPTION_LINES, selectLabel: "details", options: toolOptions(tools),
  }, (value) => {
    const tool = tools.find(({ canonicalName }) => canonicalName === value);
    if (tool) services.overlay.openPager(tool.toolName, toolDetails(tool), undefined, undefined, "plain");
  });
}

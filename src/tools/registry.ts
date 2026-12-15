import type { ToolCall, ToolResult } from "../types.js";
import {
  createInteractiveSessionHandlers,
  INTERACTIVE_SESSION_TOOL_NAMES,
} from "./interactive-session-tools.js";
import { instructionsRecordTool } from "./instructions.js";
import { credentialTools } from "./credentials.js";
import {
  canonicalizeExternalToolName,
  externalToolDispatcher,
  externalToolNames,
  isExternalToolName,
} from "./external-tools.js";
import { isCanonicalToolName } from "../mcp/names.js";
import { skillListTool, skillLoadTool } from "./skills.js";
import { type ToolRunOptions, type ToolHandler } from "./tool-types.js";
import {
  elidedStubReuseMessage,
  findElidedStubArg,
  stripSupersededElidedArgs,
} from "../agent/message-slim.js";
import { fromWireName } from "../llm/tool-protocol.js";
import { NON_REGISTRY_TOOL_NAMES } from "./definitions.js";
import { toolRegistry_SHELL_1 } from "./handlers/shell-1.js";
import { toolRegistry_FILES_1 } from "./handlers/files-1.js";
import { toolRegistry_WEB } from "./handlers/web.js";
import { SUBAGENT_TOOL_NAMES } from "./definitions/subagents.js";
import { toolRegistry_CONTEXT_2 } from "./handlers/context-2.js";
import { toolRegistry_SHELL_3 } from "./handlers/shell-3.js";
import { toolRegistry_FILES_2 } from "./handlers/files-2.js";
import { normalizeToolCall } from "./call-normalization.js";
import { retiredToolGuidance } from "./retired-tools.js";

export { normalizeToolCall };

export type { ToolRunOptions, ToolHandler };

export const toolRegistry: Record<string, ToolHandler> = {
  ...Object.fromEntries(SUBAGENT_TOOL_NAMES.map((name) => [name, async () => ({
    ok: false,
    exitCode: 1,
    output: "Subagent tools require the active parent session with /orchestration on.",
  })])),
  ...createInteractiveSessionHandlers(),
  ...credentialTools,
  ...toolRegistry_SHELL_1,
  ...toolRegistry_FILES_1,
  ...toolRegistry_WEB,
  ...toolRegistry_CONTEXT_2,
  ...toolRegistry_SHELL_3,
  ...toolRegistry_FILES_2,
  async "skill.list"(args) {
    return skillListTool(args);
  },
  async "skill.load"(args) {
    return skillLoadTool(args);
  },
  async "instructions.record"(args) {
    return instructionsRecordTool(args);
  },
};

export function availableToolNames(): string[] {
  return Object.keys(toolRegistry);
}

export function isClientOwnedToolName(name: string): boolean {
  return toolRegistry[name] !== undefined || NON_REGISTRY_TOOL_NAMES.has(name);
}

export function knownToolNames(): string[] {
  return [...Object.keys(toolRegistry), ...NON_REGISTRY_TOOL_NAMES].sort();
}

export function unknownToolErrorMessage(name: string): string {
  const retired = retiredToolGuidance(name);
  if (retired) return retired;
  const known = knownToolNames();
  const external = externalToolNames();
  const mapped = fromWireName(name);
  const hint =
    mapped && mapped !== name && known.includes(mapped)
      ? ` Did you mean ${mapped}?`
      : "";
  const extra =
    external.length > 0 ? `, ${[...external].sort().join(", ")}` : "";
  return `Unknown tool: ${name}.${hint} Tool names are dotted namespace.action pairs (task.update, not task_update). Available tools: ${known.join(", ")}${extra}`;
}

export function extractResultUrls(output: string): string[] {
  const brace = output.indexOf("{");
  if (brace >= 0) {
    try {
      const parsed = JSON.parse(output.slice(brace)) as {
        results?: Array<{ url?: unknown }>;
      };
      const urls = (parsed.results ?? [])
        .map((r) => (typeof r.url === "string" ? r.url : ""))
        .filter((u) => u.startsWith("http://") || u.startsWith("https://"));
      if (urls.length > 0) return urls;
    } catch {
    }
  }
  const matches = output.match(/https?:\/\/[^\s"]+/g);
  return matches ? matches.map((u) => u.replace(/[",]+$/, "")) : [];
}

export function normalizeToolResult(
  name: string,
  result: ToolResult,
): ToolResult {
  if (result.output.trim()) return result;
  if (result.truncated && (name === "web.fetch" || name === "http.fetch")) return result;
  const exit =
    result.exitCode === undefined ? "" : ` (exit=${result.exitCode})`;
  return {
    ...result,
    output: result.ok
      ? `Tool ${name} completed successfully${exit}, but produced no textual output.`
      : `Tool ${name} failed${exit} without textual output.`,
  };
}

export async function runToolCall(
  call: ToolCall,
  options: ToolRunOptions = {},
): Promise<ToolResult> {
  const parsed = normalizeToolCall(call);
  const normalized = {
    ...parsed,
    args: stripSupersededElidedArgs(parsed.args),
  };
  const handler = toolRegistry[normalized.name];
  if (!handler) {
    const dispatcher = externalToolDispatcher();
    const canonical = dispatcher
      ? canonicalizeExternalToolName(normalized.name)
      : normalized.name;
    if (dispatcher?.hasTool(canonical) === true) {
      return normalizeToolResult(
        canonical,
        await dispatcher.callTool(canonical, normalized.args, {
          ...(options.signal ? { signal: options.signal } : {}),
        }),
      );
    }
    if (isCanonicalToolName(normalized.name)) {
      return {
        ok: false,
        exitCode: 1,
        output:
          dispatcher?.unavailableToolMessage?.(normalized.name) ??
          `MCP tool "${normalized.name}" is unavailable: no MCP server is connected. Run /mcp status.`,
      };
    }
    throw new Error(unknownToolErrorMessage(normalized.name));
  }
  const elidedStub = findElidedStubArg(normalized.args);
  if (elidedStub) {
    return {
      ok: false,
      exitCode: 1,
      output: elidedStubReuseMessage(elidedStub.key),
    };
  }
  return normalizeToolResult(
    normalized.name,
    await handler(normalized.args, options),
  );
}

export const PARALLEL_SAFE_TOOLS = new Set([
  "fs.read",
  "http.fetch",
  "image.ocr",
  "image.view",
  "pdf.read",
  "web.search",
  "web.fetch",
  "shell.jobs",
  "shell.tail",
  "skill.list",
  "skill.load",
]);



export function normalizeBatchToolName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  if (toolRegistry[trimmed] || NON_REGISTRY_TOOL_NAMES.has(trimmed))
    return trimmed;
  const external = canonicalizeExternalToolName(trimmed);
  if (isExternalToolName(external)) return external;
  const mapped = fromWireName(trimmed);
  if (mapped && (toolRegistry[mapped] || NON_REGISTRY_TOOL_NAMES.has(mapped)))
    return mapped;
  if (!trimmed.includes(".") && trimmed.includes("_")) {
    const dotted = trimmed.replace(/_/g, ".");
    if (toolRegistry[dotted] || NON_REGISTRY_TOOL_NAMES.has(dotted))
      return dotted;
  }
  return trimmed;
}

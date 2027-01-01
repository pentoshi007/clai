import { mcpCodeEnabled } from "../../../tools/definitions/mcp-code.js";
import type { ChatMessage, Mode } from "../../../types.js";
import type { McpRuntime, McpRuntimeState } from "../../../mcp/runtime.js";
import { schemaHints, type McpPromptCatalog } from "../../../mcp/prompt-catalog.js";
import { preferredMcpTools } from "../../context/compaction-mcp.js";
import { estimateMessagesTokens } from "../../request-accounting.js";
import { MCP_CONTEXT_PREFIX, MCP_SCHEMAS_PREFIX, upsertKeyed } from "../../injected-blocks.js";

function missingSchemas(messages: readonly ChatMessage[], lines: string[]): string[] {
  const shown = new Set<string>();
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role !== "system") continue;
    const catalog = message.content.startsWith(MCP_CONTEXT_PREFIX);
    if (!catalog && !message.content.startsWith(MCP_SCHEMAS_PREFIX)) continue;
    for (const line of message.content.split("\n")) shown.add(line);
    if (catalog) break;
  }
  return lines.filter(line => !shown.has(line));
}

function addSchemaHints(messages: ChatMessage[], catalog: McpPromptCatalog, prompt: string, budget: number): void {
  if (!catalog.deferred.length) return;
  const available = Math.max(0, budget - estimateMessagesTokens(messages));
  const room = Math.min(4_800, Math.floor(available / 8));
  const lines = schemaHints(catalog.deferred, prompt, preferredMcpTools(messages), room);
  const missing = missingSchemas(messages, lines);
  if (!missing.length) return;
  messages.push({ role: "system", content: [MCP_SCHEMAS_PREFIX, ...missing].join("\n") });
}

export function createMcpTurnContext(
  runtime: Pick<McpRuntime, "getState" | "promptCatalog"> | undefined, mode: Mode, nativeTools: boolean, prompt: string, limit: number, codeMode = mcpCodeEnabled(),
) {
  const catalogChars = Math.max(1_500, Math.min(24_000, Math.floor(limit / 8)));
  let state: McpRuntimeState | undefined;
  let catalog: McpPromptCatalog | undefined;
  let applied: ChatMessage[] | undefined;
  const getMcpContext = () => {
    if (runtime && runtime.getState() !== state) {
      state = runtime.getState();
      catalog = runtime.promptCatalog({
        nativeTools, askMode: mode === "ask", planMode: mode === "plan", codeMode: mode === "agent" && codeMode, catalogChars,
      });
    }
    return catalog?.context;
  };
  const refresh = (messages: ChatMessage[]) => {
    if (!runtime || (applied === messages && state === runtime.getState())) return;
    applied = messages;
    upsertKeyed(messages, MCP_CONTEXT_PREFIX, getMcpContext());
    if (catalog) addSchemaHints(messages, catalog, prompt, limit);
  };
  return { getMcpContext, refresh };
}

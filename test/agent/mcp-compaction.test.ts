import { preferredMcpTools } from "../../src/agent/context/compaction-mcp.js";
import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../../src/types.js";
import { compactMessages, compactMessagesWithSummary, estimateMessagesTokens } from "../../src/agent/context-manager.js";
import { MCP_CONTEXT_PREFIX } from "../../src/agent/injected-blocks.js";

const summary = "- Goal: continue checking the documentation records.\n- Decision: use the configured server.\n- Next: verify the remaining records.";
const previous = `${MCP_CONTEXT_PREFIX}\nSelection: off`;
const active = `${MCP_CONTEXT_PREFIX}\nSelection: server docs. Active tools: 20.`;
const history: ChatMessage[] = [
  { role: "system", content: "stable" },
  { role: "user", content: "Inspect the records." },
  { role: "system", content: previous },
  { role: "assistant", content: "Tools enabled." },
  { role: "system", content: active },
  { role: "assistant", content: "Records checked. ".repeat(300) },
  { role: "user", content: "Continue." },
  { role: "assistant", content: "Reading more records." },
];
const options = { keepRecent: 2, budgetTokens: 0 };

describe("MCP continuity outside automatic compaction", () => {
  it.each(["manual", "plan-implement"] as const)("preserves only the latest catalog during %s compaction", async purpose => {
    const result = await compactMessagesWithSummary(history, async () => summary, {
      ...options, ...(purpose === "manual" ? {} : { purpose }),
    });
    expect(result.summarized).toBe(true);
    expect(result.messages.filter(m => m.content.startsWith(MCP_CONTEXT_PREFIX))).toEqual([history[4]]);
    expect(result.afterTokens).toBe(estimateMessagesTokens(result.messages));
  });

  it("retains the current catalog through mechanical compaction and honors clearing", () => {
    const messages = compactMessages(history, options);
    expect(messages.filter(m => m.content.startsWith(MCP_CONTEXT_PREFIX))).toEqual([history[4]]);
    const cleared = compactMessages([...history, { role: "system", content: `${MCP_CONTEXT_PREFIX}\n(cleared)` }], options);
    expect(cleared.some(m => m.content.startsWith(MCP_CONTEXT_PREFIX))).toBe(false);
  });
});

it("orders successful calls by frequency and recency within the active session", () => {
  const receipt = (name: string, ok = true): ChatMessage => ({ role: "tool", ok, content: `Tool mcp.docs.${name} result (exit=0, ok=true):\nprivate values` });
  const messages: ChatMessage[] = [receipt("old"), { role: "system", content: previous }, receipt("hot"), receipt("hot"), receipt("oldest"), receipt("latest"), receipt("failed", false)];
  expect(preferredMcpTools(messages)).toEqual(["mcp.docs.hot", "mcp.docs.latest", "mcp.docs.oldest"]);
  expect(preferredMcpTools([...messages, { role: "system", content: previous }])).toEqual([]);
});

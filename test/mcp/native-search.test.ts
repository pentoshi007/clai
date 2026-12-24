import { buildAnthropicBody } from "../../src/llm/anthropic.js";
import { successfulRequestSnapshot } from "../../src/llm/routing/attempt-request.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createToolRouting } from "../../src/agent/turn/tool-routing.js";
import { buildSummaryRequest } from "../../src/agent/compaction/summary-request.js";
import { hasUnfinishedOutput, parseResponsesOutput } from "../../src/llm/responses-parse.js";
import { responsesStream } from "../../src/llm/responses-stream.js";
import { withRequestOptionFallback } from "../../src/llm/routing/request-option-fallback.js";
import type { ChatMessage, CompletionRequest, ProviderId, ToolDefinition } from "../../src/types.js";
import { wirePrefix, expectWirePrefix } from "../agent/wire-prefix.js";

const clientSearch = {
  type: "tool_search_call", execution: "client", call_id: "find", status: "completed", arguments: { query: "list records" },
};
const entry: ToolDefinition = {
  name: "mcp.example.list-records", wireName: "mcp_example_list_records_093af223", description: "List records",
  parameters: { type: "object", properties: { id: { type: "number" } } },
};
const openai = "gpt-5.4";
const claude = "claude-sonnet-4-6";

function fixture(provider: ProviderId, model: string, mcpPresent = true) {
  const routing = createToolRouting({ mode: "agent", mcpPresent, subagents: false, toolCalling: "native", useCompactSystemPrompt: () => false });
  const tools = routing.selectToolDefs(true, false, provider, model);
  const messages: ChatMessage[] = [
    { role: "system", content: "Use MCP." },
    { role: "user", content: "Look up the record" },
    { role: "assistant", content: "", toolCalls: [{ name: "mcp.search", id: "find", args: clientSearch.arguments }] },
    { role: "tool", name: "mcp.search", toolCallId: "find", ok: true, content: JSON.stringify([entry]) },
    { role: "assistant", content: "", toolCalls: [{ name: entry.name, id: "list", args: { id: 1 } }] },
    { role: "tool", name: entry.name, toolCallId: "list", ok: true, content: "found" },
  ];
  return { provider, model, messages, tools, toolChoice: "auto" as const, parallelToolCalls: true };
}

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("client-executed native MCP search", () => {
  it("only accepts complete client lookups, not hosted searches or corrupted calls", () => {
    expect(parseResponsesOutput({ output: [clientSearch] }).toolCalls).toMatchObject([{ name: "mcp.search", args: clientSearch.arguments, id: "find" }]);
    expect(parseResponsesOutput({ output: [{ ...clientSearch, execution: "server" }] }).toolCalls).toEqual([]);
    expect(hasUnfinishedOutput([{ ...clientSearch, call_id: null }])).toBe(true);
    expect(hasUnfinishedOutput([{ ...clientSearch, arguments: "broken" }])).toBe(true);
  });

  it("parses a terminal SSE search once", async () => {
    const event = { type: "response.completed", response: { id: "resp_1", output: [clientSearch], status: "completed" } };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: { "Content-Type": "text/event-stream" } })));
    const result = await responsesStream({
      providerId: "openai", displayName: "OpenAI", baseUrl: "https://api.openai.com/v1", artifactDialect: "openai-compatible",
      terminalPolicy: { proofs: ["response-completed"], naturalEofAccepted: false },
      buildHeaders: () => ({}), reasoningPayload: () => undefined, bodyExtras: () => ({}),
    }, { ...fixture("openai", openai), messages: [{ role: "user", content: "search" }] }, {}, vi.fn());
    expect(result.toolCalls).toMatchObject([{ name: "mcp.search", id: "find", args: clientSearch.arguments }]);
  });

  it("replays paired Responses items with the original call id, wire name and strictness", () => {
    const request = fixture("openai", openai);
    const { header, timeline } = wirePrefix(request, "responses");
    expect(header).toContain('"type":"tool_search","execution":"client"');
    expect(header).not.toContain(entry.wireName);
    expect(timeline.map(part => JSON.parse(part))).toEqual(expect.arrayContaining([
      clientSearch,
      expect.objectContaining({ type: "tool_search_output", execution: "client", call_id: "find", tools: [expect.objectContaining({
        name: entry.wireName, parameters: entry.parameters, strict: false, defer_loading: true,
      })] }),
      expect.objectContaining({ type: "function_call", name: entry.wireName }),
    ]));
    expectWirePrefix({ ...request, messages: request.messages.slice(0, 2) }, request, "responses");
  });

  it("returns Claude inline references backed by deferred functions only after search", () => {
    const request = fixture("anthropic", claude);
    const { header, timeline } = wirePrefix(request, "anthropic");
    expect(header).toContain('"defer_loading":true');
    expect(header).toContain(entry.wireName);
    expect(timeline.join("")).toContain(`"type":"tool_reference","tool_name":"${entry.wireName}"`);
    expect(timeline.join("")).toContain(`"name":"${entry.wireName}"`);
    expect(wirePrefix({ ...request, messages: request.messages.slice(0, 2) }, "anthropic").header).not.toContain(entry.wireName);
  });
});

describe("native search fallback and compaction prefix", () => {
  it.each([["openai", openai, "responses"], ["anthropic", claude, "anthropic"]] as const)("keeps the %s wire prefix for the summary call", (provider, model, route) => {
    const baseRequest = fixture(provider, model);
    const request = buildSummaryRequest({ provider, model, baseRequest, prompt: "Summarize", systemContent: "", maxTokens: 4096, stream: false });
    expect(request.messages.at(-1)?.content).toBe("Summarize");
    expectWirePrefix(baseRequest, request, route);
  });

  it("keeps the portable wrapper on non-native routes, absent runtimes and when disabled", () => {
    for (const [provider, model] of [["openai", "gpt-5.3"], ["anthropic", "claude-opus-4-1"], ["gemini", "gemini-3-pro"]] as const) {
      const names = fixture(provider, model).tools?.map(tool => tool.name);
      expect(names).not.toContain("mcp.search");
      expect(names).toContain("mcp.call");
    }
    expect(fixture("openai", openai, false).tools?.some(tool => tool.name === "mcp.search")).toBe(false);
    vi.stubEnv("CLAI_MCP_NATIVE_SEARCH", "0");
    expect(wirePrefix(fixture("openai", openai), "responses").header).not.toContain('"tool_search"');
  });

  it("adapts a provider feature rejection without changing history or replaying calls", async () => {
    const request = fixture("openai", openai);
    const attempts: CompletionRequest[] = [];
    await withRequestOptionFallback(request, "initial", async candidate => {
      attempts.push(candidate);
      if (attempts.length === 1) throw Object.assign(Error("unsupported tool_search"), { status: 400 });
    }, () => true, undefined);
    expect(attempts).toHaveLength(2);
    expect(attempts[1]?.messages).toEqual(request.messages);
    const wire = wirePrefix(attempts[1]!, "responses");
    expect(wire.header).toContain("mcp_call");
    expect(wire.header).not.toContain("tool_search");
    expect(wire.timeline.join("")).not.toContain("tool_search_output");
  });
});

function searchDuringCompaction(provider: ProviderId, model: string, previouslyLoaded: boolean) {
  const original = fixture(provider, model);
  if (!previouslyLoaded) original.messages = original.messages.slice(0, 2);
  const baseRequest = successfulRequestSnapshot(provider, model, original);
  const next = { ...entry, name: "mcp.example.get-record", wireName: "mcp_example_get_record_a87ddf45" };
  const history: ChatMessage[] = [
    ...original.messages,
    { role: "assistant", content: "", toolCalls: [{ name: "mcp.search", id: "new", args: { query: "get record" } }] },
    { role: "tool", name: "mcp.search", toolCallId: "new", ok: true, content: JSON.stringify([next]), mcpTools: [next.name] },
    { role: "system", content: `MCP TOOL SCHEMAS\n- ${next.name} args={}` },
  ];
  const summary = buildSummaryRequest({ provider, model, baseRequest, history, prompt: "Summarize", systemContent: "", maxTokens: 4096, stream: true });
  expect(summary.messages.slice(0, -1)).toEqual(history);
  return { original, summary, next };
}

it.each([false, true])("keeps Claude's exact controls, definitions and cache breakpoints when a search just completed (prior discovery: %s)", previouslyLoaded => {
  const { original, summary, next } = searchDuringCompaction("anthropic", claude, previouslyLoaded);
  const serialize = (request: CompletionRequest): { messages: unknown[]; tools: unknown[]; system: unknown[] } => JSON.parse(buildAnthropicBody(request, true));
  const before = serialize(original);
  const after = serialize(summary);
  expect(after.tools).toEqual(before.tools);
  expect(after.system).toEqual(before.system);
  expect(after.messages.slice(0, before.messages.length)).toEqual(before.messages);
  const suffix = JSON.stringify(after.messages.slice(before.messages.length));
  expect(suffix).toContain(next.name);
  expect(suffix).toContain("MCP TOOL SCHEMAS");
  expect(suffix).not.toContain("tool_reference");
  expectWirePrefix(original, summary, "anthropic");
});

it("appends a new Responses search result without moving the cached prefix", () => {
  const { original, summary, next } = searchDuringCompaction("openai", openai, true);
  expectWirePrefix(original, summary, "responses");
  const prior = wirePrefix(original, "responses");
  const tail = wirePrefix(summary, "responses").timeline.slice(prior.timeline.length).join("");
  expect(tail).toContain("tool_search_output");
  expect(tail).toContain(next.wireName);
});

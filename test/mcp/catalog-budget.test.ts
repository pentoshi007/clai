import type { ChatMessage } from "../../src/types.js";
import { createMcpTurnContext } from "../../src/agent/turn/setup/mcp-context.js";
import { compactMessagesWithSummary } from "../../src/agent/context-manager.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { McpManager } from "../../src/mcp/manager.js";
import { McpRuntime } from "../../src/mcp/runtime.js";
import type { McpToolDescriptor } from "../../src/mcp/types.js";
import { toToolMetadata } from "../../src/mcp/results.js";
import { MCP_CONTEXT_CATALOG_CHARS, toolCatalogPage } from "../../src/mcp/catalog.js";

const roots: string[] = [];
const runtimes: McpRuntime[] = [];

function tool(index: number) {
  return {
    name: `lookup_${String(index).padStart(4, "0")}`,
    description: `Look up ${index % 2 ? "tickets" : "documentation"} ${"details ".repeat(100)}Use resolve_record first and pass its returned record id.`,
    inputSchema: {
      type: "object",
      properties: {
        query: {
          $ref: "#/$defs/Query",
          description: `${"Query guidance. ".repeat(30)}Use the exact returned record id, not its display name.`,
          examples: ["record:one"],
        },
      },
      required: ["query"],
      $defs: { Query: { type: "string", minLength: 1 } },
    },
    annotations: { readOnlyHint: true },
  };
}

async function runtime(catalog: number | readonly McpToolDescriptor[], policy: Record<string, unknown> = {}): Promise<McpRuntime> {
  const response = (method: string) => {
    if (method === "initialize") {
      return { protocolVersion: "2025-06-18", capabilities: { tools: {} }, instructions: "Use resolve_record first. Token: fixture-secret" };
    }
    if (method === "tools/list") {
      const tools = typeof catalog === "number" ? Array.from({ length: catalog }, (_, index) => tool(index)) : catalog;
      return { tools };
    }
    return { content: [{ type: "text", text: "found" }] };
  };
  const root = mkdtempSync(join(tmpdir(), "clai-mcp-budget-"));
  roots.push(root);
  mkdirSync(join(root, ".clai"));
  writeFileSync(
    join(root, ".clai", "mcp.json"),
    JSON.stringify({ servers: { docs: { command: "fixture", env: { TOKEN: "fixture-secret" }, ...policy } } }),
  );
  const manager = new McpManager({
    discovery: {
      workspaceFolder: root,
      homeDir: root,
      env: { CLAI_MCP_CONFIG: join(root, ".clai", "mcp.json") },
    },
    transportFactory: () => ({
      kind: "stdio",
      start: async () => undefined,
      request: async (request) => ({
        jsonrpc: "2.0",
        id: request.id,
        result: response(request.method),
      }),
      notify: async () => undefined,
      close: async () => undefined,
      sessionId: () => undefined,
      setProtocolVersion: () => undefined,
    }),
  });
  const instance = new McpRuntime({ manager });
  runtimes.push(instance);
  await instance.start();
  instance.selectAll();
  return instance;
}

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.closeAll()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("MCP catalogs under a context budget", () => {
  it("defers large catalogs while keeping every selected tool callable", async () => {
    const instance = await runtime(1_000);
    const context = instance.promptContext({ nativeTools: true })!;
    expect(context.length).toBeLessThan(MCP_CONTEXT_CATALOG_CHARS);
    expect(context).toContain("schemas are deferred");
    expect(context).toContain("Active tools: 1000");
    expect(context).not.toContain("args=");
    expect((await instance.callTool("mcp.docs.lookup_0999", { query: "latest" })).output).toBe(
      "found",
    );
    const page = await instance.agentTools("docs", { query: "lookup_0999" });
    expect(page.output).toContain("mcp.docs.lookup_0999");
    expect(page.output).toContain('"$defs":{"Query"');
    expect(page.output).toContain('"$ref":"#/$defs/Query"');
    expect(page.output).not.toContain("lookup_0000");
  });

  it("exposes every name even when a full schema page shows fewer than twenty tools", async () => {
    const instance = await runtime(20);
    const context = instance.promptContext({ nativeTools: true })!;
    for (let i = 0; i < 20; i++) expect(context).toContain(tool(i).name);
    const batch = await instance.agentTools("docs", { names: ["lookup_0019", "mcp.docs.lookup_0002"] });
    expect(batch.output).toContain("mcp.docs.lookup_0019 [read-only; active] args=");
    expect(batch.output).toContain("mcp.docs.lookup_0002 [read-only; active] args=");
    expect(batch.output).not.toContain("mcp.docs.lookup_0000");
    expect(batch.output).not.toContain("Next cursor");
  });

  it("redacts server guidance and field documentation and only shows selected server instructions", async () => {
    const instance = await runtime([{
      name: "show", title: "Open fixture-secret",
      inputSchema: { type: "object", properties: { id: { type: "string", description: "Record fixture-secret", examples: ["fixture-secret"] } } },
    }]);
    const context = instance.promptContext({ nativeTools: true });
    expect(context).toContain('untrusted guidance="Use resolve_record first. Token: ***"');
    expect(context).toContain("Record ***");
    expect(context).not.toContain("fixture-secret");
    expect((await instance.agentTools("docs")).output).not.toContain("fixture-secret");
    instance.selectOff();
    expect(instance.promptContext({ nativeTools: true })).not.toContain("resolve_record");
  });

  it("browses names across page boundaries without loading schemas or changing selection", async () => {
    const instance = await runtime(100);
    instance.selectOff();
    const result = await instance.agentTools(undefined, { namesOnly: true });
    expect(result.output).toContain("tools 1–100 of 100");
    expect(result.output).toContain("mcp.docs.lookup_0099");
    expect(result.output).not.toContain("args=");
    expect(result.output).not.toContain("Next cursor");
    expect(instance.toolNames()).toEqual([]);
  });
});

describe("MCP catalog guidance and availability", () => {
  it("keeps small catalogs inline and stable across an unchanged refresh", async () => {
    const instance = await runtime(2);
    const before = instance.promptContext({ nativeTools: true });
    const signature = instance.getState().catalogSignature;
    await instance.refresh();
    expect(instance.getState().catalogSignature).toBe(signature);
    expect(instance.promptContext({ nativeTools: true })).toBe(before);
    expect(before).toContain("args=");
  });

  it("returns full prerequisites and field guidance when the inline summary is shortened", async () => {
    const instance = await runtime(2);
    const context = instance.promptContext({ nativeTools: true })!;
    const original = tool(0);
    const page = await instance.agentTools("docs", { query: "lookup_0000" });
    expect(context).not.toContain(original.description);
    expect(context).toContain("inline catalog is a summary");
    expect(page.output).toContain(original.description);
    expect(page.output).toContain(JSON.stringify(original.inputSchema));
    expect(page.output).toContain("Use resolve_record first");
    expect(page.output).toContain("not its display name");
    expect(page.output).toContain('"examples":["record:one"]');
    expect(page.output).toContain("properly typed JSON values");
  });

  it("distinguishes discovery from selection and supplies the exact enable action", async () => {
    const instance = await runtime(2);
    instance.selectOff();
    const inactive = await instance.agentTools("docs", { query: "lookup_0000" });
    expect(inactive.output).toContain('inactive; enable with mcp.enable {"server":"docs"}');
    const failure = await instance.callTool("mcp.docs.lookup_0000", { query: "record:one" });
    expect(failure.ok).toBe(false);
    expect(failure.output).toContain('mcp.enable {"server":"docs"}');
    await instance.agentEnable("docs");
    expect((await instance.agentTools("docs", { query: "lookup_0000" })).output).toContain(
      "[read-only; active]",
    );
    expect((await instance.callTool("mcp.docs.lookup_0000", { query: "record:one" })).ok).toBe(true);
  });

  it("keeps unknown-tool failures bounded even for thousands of tools", async () => {
    const instance = await runtime(1_000);
    const failure = await instance.callTool("mcp.docs.missing", {});
    expect(failure.ok).toBe(false);
    expect(failure.output.length).toBeLessThan(1_000);
    expect(failure.output).toContain("Search with mcp.tools");
    expect(failure.output).toContain("1000 total");
  });
});

describe("MCP schema and mode constraints", () => {
  it("uses query limits after ask-mode filtering and rejects cursors after a selection change", async () => {
    const write = { ...tool(0), annotations: { readOnlyHint: false } };
    const instance = await runtime([write, tool(1)]);
    const options = { askMode: true, query: "lookup", limit: 1 };
    const first = await instance.agentTools("docs", options);
    expect(first.output).toContain("lookup_0001 [read-only; active]");
    const cursor = /Next cursor: ([a-f0-9]+:\d+)/.exec(first.output)![1]!;
    instance.selectOff();
    const stale = await instance.agentTools("docs", { ...options, cursor });
    expect(stale.ok).toBe(false);
    expect(instance.unavailableToolMessage("mcp.docs.lookup_0001", true)).not.toContain("mcp.enable");
  });

  it("checks declared constraints without guessing about references, open fields or valid nulls", async () => {
    const instance = await runtime([{
      name: "get", annotations: { readOnlyHint: true },
      inputSchema: {
        type: "object", required: ["title", 1], properties: {
          title: { type: ["string", "null"], maxLength: 1 }, count: { type: "integer", minimum: 1 },
          page: { enum: [1, 2] }, filter: { $ref: "#/$defs/Filter" },
        },
        $defs: { Filter: { type: "object" } },
      },
    }]);
    const call = (args: Record<string, unknown>) => instance.callTool("mcp.docs.get", args);
    expect((await call({ title: 8, page: 5, count: 0 })).output).toContain("Not sent: title expects string|null; page expects a schema enum value; count expects at least 1");
    expect((await call({ title: "long" })).ok).toBe(false);
    expect((await call({ title: "🚀", count: "2", page: 2, extra: true })).ok).toBe(true);
    expect((await call({ title: null, filter: { x: true } })).ok).toBe(true);
  });
});

describe("MCP result order and pagination", () => {
  it("prioritizes an exact name over descriptions mentioning it", () => {
    const catalog = Array.from({ length: 20 }, (_, index) =>
      toToolMetadata("docs", {
        ...tool(index),
        description: `Related to lookup_0019: ${tool(index).description}`,
      }, `mcp_docs_${index}`),
    );
    const page = toolCatalogPage(catalog, { query: "lookup_0019", limit: 1 }, (tool) => tool.canonicalName);
    expect(page.output).toContain("mcp.docs.lookup_0019");
    expect(page.output).not.toContain("mcp.docs.lookup_0000");
    const wire = toolCatalogPage(catalog, { query: "mcp_docs_19" }, (tool) => tool.canonicalName);
    expect(wire.output).toContain("mcp.docs.lookup_0019");
    const empty = toolCatalogPage(catalog, { query: "nonexistent" }, (tool) => tool.canonicalName);
    expect(empty.output).toContain("Broaden the query");
  });

  it("pages matching schemas without skipping or repeating tools", async () => {
    const instance = await runtime(40);
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await instance.agentTools("docs", {
        query: "tickets",
        limit: 3,
        ...(cursor ? { cursor } : {}),
      });
      expect(page.ok).toBe(true);
      for (const match of page.output.matchAll(/^- (mcp\.docs\.lookup_\d+)/gm)) {
        expect(seen.has(match[1]!)).toBe(false);
        seen.add(match[1]!);
      }
      cursor = /Next cursor: ([a-f0-9]+:\d+)/.exec(page.output)?.[1];
    } while (cursor);
    expect(seen.size).toBe(20);
  });

  it("rejects stale cursors and cursors reused with another query", () => {
    const catalog = Array.from({ length: 4 }, (_, index) =>
      toToolMetadata("docs", tool(index), `mcp_docs_${index}`),
    );
    const page = toolCatalogPage(catalog, { limit: 1 }, (tool) => tool.canonicalName);
    const cursor = /Next cursor: ([a-f0-9]+:\d+)/.exec(page.output)![1]!;
    expect(
      toolCatalogPage(catalog, { cursor, query: "tickets" }, (tool) => tool.canonicalName).ok,
    ).toBe(false);
    expect(toolCatalogPage(catalog.slice(1), { cursor }, (tool) => tool.canonicalName).ok).toBe(
      false,
    );
    expect(toolCatalogPage(catalog, { cursor: "nonsense" }, (tool) => tool.canonicalName).ok).toBe(
      false,
    );
  });
});

it("pins schemas, resolves prerequisite cycles once and respects ask/off visibility", async () => {
  const catalog = Array.from({ length: 30 }, (_, i) => tool(i));
  const resolve = { name: "resolve_record", annotations: { readOnlyHint: true } };
  const write = { name: "create_record", annotations: { readOnlyHint: false } };
  const client = await runtime([...catalog, resolve, write], {
    alwaysLoad: ["lookup_0029", "create_record"], prerequisites: { resolve_record: ["lookup_0029", "invalid"] },
  });
  const context = client.promptContext({ nativeTools: true });
  expect(context).toContain("Pinned:");
  expect(context).toContain("mcp.docs.lookup_0029 args=");
  expect(context).toContain("mcp.docs.create_record args=");
  expect(context).toContain("mcp.docs.resolve_record args=");
  expect(context).not.toContain("mcp.docs.lookup_0000 args=");
  const page = await client.agentTools("docs", { names: ["lookup_0029"] });
  expect(page.output).toContain("MCP tools 1–2 of 2");
  expect(page.output).toContain("Requires: mcp.docs.resolve_record");
  expect(client.promptContext({ nativeTools: true, askMode: true })).not.toContain("create_record");
  client.selectOff();
  expect(client.promptContext({ nativeTools: true })).not.toContain("lookup_0029");
});

it.each(["mcp.search", "mcp.tools", "mcp.execute", "hint"])("rehydrates %s from the live schema after repeated compaction without another lookup", async source => {
  const catalog = Array.from({ length: 100 }, (_, index) => tool(index));
  const client = await runtime(catalog);
  const name = "mcp.docs.lookup_0099";
  const history: ChatMessage[] = [
    { role: "system", content: "stable" }, { role: "user", content: "Check a record." },
    { role: "system", content: client.promptContext({ nativeTools: true, catalogChars: 16_000 }) },
  ];
  if (source === "hint") {
    createMcpTurnContext(client, "agent", true, name, 128_000).refresh(history);
  } else {
    const result = client.agentSearch(name, {});
    const output = source === "mcp.tools" ? (await client.agentTools("docs", { names: [name] })).output : result.output;
    history.push(
      { role: "assistant", content: "", toolCalls: [{ name: source, id: "find", args: { query: name } }] },
      { role: "tool", toolCallId: "find", name: source, ok: true,
        content: source === "mcp.search" ? output : `Tool ${source} result (exit=0, ok=true):\n${output}`,
        ...(source === "mcp.tools" ? {} : { mcpTools: result.mcpTools }) },
    );
  }
  const summary = "- Goal: check records in the current collection.\n- Decision: use the active service.\n- Next: continue reading.";
  let messages = history;
  for (let round = 0; round < 2; round++) {
    messages.push({ role: "assistant", content: "checked ".repeat(800) }, { role: "user", content: "Continue." }, { role: "assistant", content: "Done." });
    const result = await compactMessagesWithSummary(messages, async () => summary, { budgetTokens: 0, keepRecent: 2 });
    expect(result.summarized).toBe(true);
    messages = result.messages;
    expect(messages.find(message => message.compaction)?.compaction?.mcpTools).toContain(name);
  }
  catalog[99]!.inputSchema.required = ["currentField"];
  await client.refresh({ force: true });
  const context = createMcpTurnContext(client, "agent", false, "Continue.", 128_000);
  const before = structuredClone(messages);
  context.refresh(messages);
  context.refresh(messages);
  expect(messages.slice(0, before.length)).toEqual(before);
  const hints = messages.filter(message => message.content.startsWith("MCP TOOL SCHEMAS"));
  expect(hints).toHaveLength(1);
  expect(hints[0]?.content).toContain(`${name} args=`);
  expect(hints[0]?.content).toContain("currentField");
  client.selectOff();
  context.refresh(messages);
  expect(messages.at(-1)?.content).toContain("Selection: off");
});

it("places prerequisites beside the highest-ranked result before the page fills", async () => {
  const client = await runtime([
    { name: "listInvoices", description: "Requires resolveCustomer" },
    { name: "listRefunds" },
    { name: "resolveCustomer" },
  ]);
  const options = { query: "list", limit: 2 };
  const first = await client.agentTools("docs", options);
  expect(first.output).toContain("- mcp.docs.listInvoices ");
  expect(first.output).toContain("- mcp.docs.resolveCustomer ");
  expect(first.output).not.toContain("- mcp.docs.listRefunds ");
  const cursor = /Next cursor: ([^.]*)\./.exec(first.output)?.[1];
  const second = await client.agentTools("docs", { ...options, cursor });
  expect(second.output).toContain("- mcp.docs.listRefunds ");
  expect(second.output).not.toContain("- mcp.docs.resolveCustomer ");
});

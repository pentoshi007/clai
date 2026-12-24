import { describe, expect, it } from "vitest";
import { MCP_TOOL_PAGE_CHARS, toolCatalogPage } from "../../src/mcp/catalog.js";
import { renderPromptCatalog, schemaHints } from "../../src/mcp/prompt-catalog.js";
import { toToolMetadata } from "../../src/mcp/results.js";
import type { McpToolMetadata } from "../../src/mcp/types.js";

function entry(name: string, description: string, server = "sales") {
  return toToolMetadata(server, {
    name, description,
    inputSchema: { type: "object", properties: { accountId: { type: "string" }, limit: { type: "integer" } }, required: ["accountId"] },
    annotations: { readOnlyHint: true },
  }, `mcp_${server}_${name}`);
}

function catalog(tools: McpToolMetadata[], budget: number) {
  const snapshot = {
    tools, createdAt: 0, statuses: [], shadowed: [], invalid: [],
    toolsByCanonicalName: new Map(tools.map(tool => [tool.canonicalName, tool])),
    toolsByWireName: new Map(tools.map(tool => [tool.wireName, tool])),
  };
  return renderPromptCatalog(snapshot, tools, "all live servers", "test", { nativeTools: true, catalogChars: budget }, []);
}

const nameOf = (tool: McpToolMetadata) => tool.canonicalName;
const cursorOf = (output: string) => /Next cursor: ([\da-f:]+)/.exec(output)?.[1];

it("exposes directly callable signatures across servers without reserving the budget for the first server", () => {
  const tools = ["east", "west"].flatMap(server => Array.from({ length: 10 }, (_, i) =>
    entry(`account_${i}`, "Find records. ".repeat(60), server)));
  const view = catalog(tools, 2500);
  expect(view.deferred).toHaveLength(20);
  expect(view.context.length).toBeLessThanOrEqual(2500);
  for (const server of ["east", "west"]) {
    const group = view.context.split("\n").find(line => line.startsWith(`mcp.${server}. + `));
    for (let i = 0; i < 10; i++) expect(group).toContain(`account_${i}(accountId:string,limit?:integer)`);
  }
});

it("still finds a capability only described at the end of an oversized index", () => {
  const tools = Array.from({ length: 4999 }, (_, i) => entry(`archive_record_${i}`, "Find records."));
  const last = entry("zone_review", "Check chargebacks for an account.");
  tools.push(last);
  const { context, deferred } = catalog(tools, 2400);
  expect(context.length).toBeLessThanOrEqual(2400);
  expect(context).toContain("namesOnly");
  expect(context).toContain("zone_review");
  expect(schemaHints(deferred, "Investigate chargebacks", [], 1500)[0]).toContain(`${last.canonicalName} args=`);
  const page = toolCatalogPage(tools, { query: "investigate chargebacks", limit: 1 }, nameOf);
  expect(page.output).toContain("related tools ranked by relevance");
  expect(page.output).toContain(last.canonicalName);
  expect(page.output).not.toContain(tools[0]!.canonicalName);
});

it("ranks the entire catalog before taking a page, including camel-case and field matches", () => {
  const tools = Array.from({ length: 40 }, (_, i) => entry(`customer_${i}`, "Related to refund status."));
  tools.push(entry("getRefundStatus", "Check a transaction."));
  for (const query of ["refund status", "refundStatus accountId"]) {
    const first = toolCatalogPage(tools, { query, limit: 1 }, nameOf);
    expect(first.output.split("\n")[1]).toBe("mcp.sales.getRefundStatus");
    expect(first.output).toContain("of 41");
  }
  const direct = toolCatalogPage(tools, { names: ["customer_3", "unknown", "getRefundStatus", "customer_3"] }, nameOf);
  expect(direct.output).toContain("of 2");
  expect(direct.output).toContain('Unmatched names: ["unknown"]');
  expect(toolCatalogPage(tools, { query: "customer", names: ["customer_3"] }, nameOf).ok).toBe(false);
});

it("prioritizes explicit dotted names over incidental bare words and handles oversized schemas", () => {
  const target = entry("payments", "Read payment data.");
  const tools = [entry("list", ""), entry("read", ""), entry("search", ""), target];
  const prompt = "Search, list and read using mcp.sales.payments.";
  expect(schemaHints(tools, prompt, [], 2000)[0]).toContain(target.canonicalName);
  const large = { ...target, inputSchema: { ...target.inputSchema, enum: ["x".repeat(4000)] } };
  const hint = schemaHints([large], prompt, [], 500).join("\n");
  expect(hint).toContain("mcp.sales.payments");
  expect(hint).toContain("mcp.tools");
  expect(hint).not.toContain("args=");
});

describe("definition continuation", () => {
  const tools = [entry("overview", "Short"), entry("report", "Large"), entry("summary", "Short")];
  const body = (tool: McpToolMetadata) => tool.toolName === "report" ? "x".repeat(60_000) : nameOf(tool);

  it("returns all characters, a usable continuation and the following tool without exceeding the control output limit", () => {
    let cursor: string | undefined;
    const chunks: string[] = [];
    do {
      const page = toolCatalogPage(tools, { cursor }, body);
      expect(page.ok).toBe(true);
      expect(page.output.length).toBeLessThanOrEqual(MCP_TOOL_PAGE_CHARS);
      chunks.push(...page.output.split("\n").filter(line => /^(x+|mcp\.sales\.\w+)$/.test(line)));
      cursor = cursorOf(page.output);
      expect(chunks.length).toBeLessThan(7);
    } while (cursor);
    expect(chunks.join("")).toBe(tools.map(body).join(""));
  });

  it("invalidates split offsets on schema, filter and visibility changes", () => {
    const cursor = cursorOf(toolCatalogPage(tools, {}, body).output)!;
    const part = cursorOf(toolCatalogPage(tools, { cursor }, body).output)!;
    expect(part).toMatch(/:1:\d+$/);
    for (const filters of [{ namesOnly: true }, { askMode: true }, { server: "sales" }, { names: tools.map(nameOf) }]) {
      expect(toolCatalogPage(tools, { cursor: part, ...filters }, body).ok).toBe(false);
    }
    const changed = tools.map(tool => ({ ...tool, inputSchema: { ...tool.inputSchema, required: ["limit"] } }));
    expect(toolCatalogPage(changed, { cursor: part }, body).ok).toBe(false);
    expect(toolCatalogPage(tools, { cursor: `${cursor}:999999` }, body).ok).toBe(false);
  });
});

import { expect, it } from "vitest";
import { toToolMetadata } from "../../src/mcp/results.js";
import { searchTools, suggestedTools } from "../../src/mcp/tool-search.js";

const tool = (name: string, description: string) => toToolMetadata("billing", { name, description }, `mcp_billing_${name}`);

it("normalizes document lengths, rewards term frequency with saturation, and favors precise tool names", () => {
  const terms = [tool("a", "chargeback mail"), tool("b", "chargeback chargeback"), tool("c", `chargeback ${"mail ".repeat(200)}`)];
  expect(searchTools(terms, "chargeback").matches.map(t => t.toolName)).toEqual(["b", "a", "c"]);
  const full = [...terms, tool("d", "chargeback ".repeat(400)), tool("getChargeback", "Inspect a payment.")];
  expect(searchTools(full, "chargeback").matches[0]?.toolName).toBe("getChargeback");
});

it("uses rarity to break a broad match and ranks relevant capabilities ahead of unrelated noise", () => {
  const terms = Array.from({ length: 80 }, (_, i) => tool(`listInvoice${i}`, "list invoice customer history"));
  const target = tool("disputeReport", "chargeback evidence");
  terms.push(target);
  const query = "please list customer chargeback history";
  expect(searchTools(terms, query).matches[0]).toBe(target);
  expect(suggestedTools(terms, query)[0]).toBe(target);
});

it("reuses postings for an identical view and invalidates on a replaced tool, reordering or filtering", () => {
  let reads = 0;
  const first = { ...tool("list", ""), get description() { reads++; return "original"; } };
  const other = tool("report", "finance");
  const updated = tool("report", "logistics");
  const catalog = [first, other];
  expect(searchTools(catalog, "finance").matches).toEqual([other]);
  expect(searchTools([...catalog], "finance").matches).toEqual([other]);
  expect(reads).toBe(1);
  expect(searchTools([first, updated], "logistics").matches).toEqual([updated]);
  expect(searchTools([first], "logistics").matches).toEqual([]);
  expect(searchTools([other, first], "original").matches[0]).toBe(first);
});

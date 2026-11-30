import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { manageRea } from "../../src/rea/runtime.js";
import { reaTestRuntime, resetRea, seedRea } from "../helpers/rea-runtime.js";

const str = { type: "string" };
const descriptor = (name: string, properties: Record<string, unknown>, required: string[], rest = {}) => ({
  name, inputSchema: { type: "object", properties, required, additionalProperties: false, ...rest },
});
const tools = [
  descriptor("procedure_pseudo_code", { procedure: str, document: str }, ["procedure"]),
  descriptor("search_strings", { pattern: str, mode: { enum: ["literal", "regex"] }, case_sensitive: { type: "boolean" } }, ["pattern"]),
  descriptor("extensible", {}, [], { patternProperties: { "^x_": str } }),
];
let root: string;
let host: ReturnType<typeof reaTestRuntime>;
let enabled: string;
const call = (tool: string, args: Record<string, unknown>) => host.runtime.callTool(`mcp.clai-rea.${tool}`, args);
beforeEach(async () => {
  resetRea();
  seedRea();
  root = mkdtempSync(join(tmpdir(), "clai-rea-contract-"));
  host = reaTestRuntime(root, { tools });
  enabled = (await manageRea(host.runtime, "enable")).output;
});
afterEach(async () => {
  await host.runtime.closeAll();
  rmSync(root, { recursive: true, force: true });
});

describe("managed REA call contracts", () => {
  it("exposes the native search and procedure options from the connected schema", () => {
    expect(enabled).toContain("procedure_pseudo_code(procedure,?document)");
    expect(enabled).toContain("search_strings(pattern,?case_sensitive:bool,?mode:literal|regex)");
  });

  it.each([
    ["procedure_pseudo_code", { address: "0x10" }, "missing procedure", "unknown address"],
    ["search_strings", { query: "needle", detail: "summary" }, "missing pattern", "unknown query"],
    ["search_strings", { pattern: "needle", mode: "glob" }, "mode", "literal|regex"],
    ["procedure_pseudo_code", { procedure: 16 }, "procedure", "string"],
  ] as const)("rejects an invalid %s locally with the actionable mismatch", async (name, args, field, reason) => {
    const before = host.calls.length;
    const result = await call(name, args);
    expect(result.ok).toBe(false);
    expect(result.output).toContain(field);
    expect(result.output).toContain(reason);
    expect(host.calls).toHaveLength(before);
  });

  it("dispatches corrected, coerced and pattern-property arguments exactly once", async () => {
    const before = host.calls.length;
    expect((await call("procedure_pseudo_code", { procedure: "0x10" })).ok).toBe(true);
    expect((await call("search_strings", { pattern: "needle", case_sensitive: "false" })).ok).toBe(true);
    expect((await call("extensible", { x_future: "yes" })).ok).toBe(true);
    expect(host.calls.slice(before).map(c => c.params)).toMatchObject([
      { arguments: { procedure: "0x10" } }, { arguments: { pattern: "needle", case_sensitive: false } }, { arguments: { x_future: "yes" } },
    ]);
  });
});

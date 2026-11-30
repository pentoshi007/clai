import { describe, expect, it } from "vitest";
import { reaMemoryOptions } from "../../src/rea/memory.js";
import { reaServerDefinition } from "../../src/rea/runtime.js";

const gib = 1024 ** 3;

describe("managed REA heap budgets", () => {
  it.each([
    [1, 256, "256m"], [2, 512, "512m"], [4, 768, "1024m"], [64, 768, "1024m"],
  ] as const)("sets independent Node and headless JVM ceilings at %i GiB", (size, nodeMiB, jvm) => {
    const options = reaMemoryOptions({}, size * gib);
    expect(options.nodeArgs).toContain(`--max-old-space-size=${nodeMiB}`);
    expect(options.engineEnv).toEqual({ GHIDRA_HEADLESS_MAXMEM: jvm });
  });

  it("retains the user's Ghidra settings in headless-first order", () => {
    const env = { GHIDRA_MAXMEM: "3G" };
    expect(reaMemoryOptions(env).engineEnv.GHIDRA_HEADLESS_MAXMEM).toBe("3G");
    expect(reaMemoryOptions({ ...env, GHIDRA_HEADLESS_MAXMEM: "1536M" }).engineEnv.GHIDRA_HEADLESS_MAXMEM).toBe("1536M");
  });

  it.each(["0", "127", "65537", "1G", "512.5", "256 --inspect", ""])('rejects an invalid heap setting: %j', heap => {
    expect(() => reaMemoryOptions({ CLAI_REA_NODE_HEAP_MIB: heap })).toThrow(/128 to 65536/);
  });

  it("passes V8 options only to the managed process, before the REA entrypoint", () => {
    const installation = { version: "7.0.0", node: "/node", entry: "/rea.mjs", directory: "/rea" };
    const config = reaServerDefinition(installation, "/root", { CLAI_REA_NODE_HEAP_MIB: "1536" }).config;
    expect(config).toMatchObject({ transport: "stdio", command: "/node", args: ["--optimize-for-size", "--max-old-space-size=1536", "/rea.mjs", "mcp"], env: { NODE_OPTIONS: "" } });
  });
});

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { findBunExecutable } from "../../src/os/bun-runtime.js";

const bun = findBunExecutable();

it.skipIf(!bun)("keeps MCP keys masked through successive OpenTUI fields", () => {
  const path = fileURLToPath(new URL("./mcp-setup.native.ts", import.meta.url));
  const result = spawnSync(bun!, ["run", path], { encoding: "utf8", timeout: 45000, maxBuffer: 4 * 1024 * 1024 });
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("OpenTUI MCP setup passed");
}, 50000);

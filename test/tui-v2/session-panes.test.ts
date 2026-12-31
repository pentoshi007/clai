import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { findBunExecutable } from "../../src/os/bun-runtime.js";

const bun = findBunExecutable();

it.skipIf(!bun)("renders session panes using native pointer and keyboard controls", () => {
  const result = spawnSync(bun!, ["run", fileURLToPath(new URL("./session-panes.native.ts", import.meta.url))], {
    encoding: "utf8", timeout: 45000,
  });
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("Native session panes passed");
}, 50000);

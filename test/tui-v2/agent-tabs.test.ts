import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { findBunExecutable } from "../../src/os/bun-runtime.js";

const bun = findBunExecutable();

it.skipIf(!bun)("shows each subagent in its own native tab without disturbing the main turn", () => {
  const result = spawnSync(bun!, ["run", fileURLToPath(new URL("./agent-tabs.native.ts", import.meta.url))], {
    encoding: "utf8",
    timeout: 25000,
    maxBuffer: 4 * 1024 * 1024,
  });
  expect(result.error).toBeUndefined();
  expect(result.signal, result.stderr).toBeNull();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("Native agent tabs passed");
}, 30000);

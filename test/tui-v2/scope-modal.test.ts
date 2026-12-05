import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { findBunExecutable } from "../../src/os/bun-runtime.js";

const bun = findBunExecutable();

it.skipIf(!bun)("edits and persists both lists through the native OpenTUI scope editor", () => {
  const script = fileURLToPath(new URL("./scope-modal.native.ts", import.meta.url));
  const result = spawnSync(bun!, ["run", script], { encoding: "utf8", timeout: 30_000 });
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("Native scope editor passed");
}, 35_000);

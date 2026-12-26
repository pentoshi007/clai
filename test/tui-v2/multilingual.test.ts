import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { findBunExecutable } from "../../src/os/bun-runtime.js";

const bun = findBunExecutable();
it.skipIf(!bun).each(["multilingual", "multilingual-input", "tasks-redraw"])("keeps terminal rows intact: %s", name => {
  const result = spawnSync(bun!, ["run", fileURLToPath(new URL(`./${name}.native.ts`, import.meta.url))], {
    env: { ...process.env, CLAI_OFFLINE: "1", CLAI_NO_UPDATE_CHECK: "1" },
    encoding: "utf8", timeout: 30_000,
  });
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toMatch(/Native .+ passed/);
}, 35_000);

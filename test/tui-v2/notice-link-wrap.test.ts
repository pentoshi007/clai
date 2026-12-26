import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { findBunExecutable } from "../../src/os/bun-runtime.js";

const bun = findBunExecutable();

it.skipIf(!bun)("keeps link styling across every wrapped notice line", () => {
  const result = spawnSync(bun!, ["run", fileURLToPath(new URL("./notice-link-wrap.native.ts", import.meta.url))], {
    encoding: "utf8",
    timeout: 45_000,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, CLAI_NO_UPDATE_CHECK: "1", CLAI_DISABLE_KEYCHAIN: "1" },
  });
  expect(result.error, result.stderr || result.stdout).toBeUndefined();
  expect(result.signal, result.stderr || result.stdout).toBeNull();
  expect(result.status, result.stderr || result.stdout).toBe(0);
  expect(result.stdout).toContain("Native notice link wrap passed");
}, 50_000);

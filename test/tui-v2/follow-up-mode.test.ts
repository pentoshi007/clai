import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { findBunExecutable } from "../../src/os/bun-runtime.js";

const bun = findBunExecutable();
it.skipIf(!bun).each([false, true])("toggles native OpenTUI follow-up delivery with kitty keys=%s", (kitty) => {
  const script = fileURLToPath(new URL("./follow-up-mode.native.ts", import.meta.url));
  const result = spawnSync(bun!, ["run", script, ...(kitty ? ["--kitty"] : [])], { encoding: "utf8", timeout: 15_000 });
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
}, 20_000);

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { findBunExecutable } from "../../src/os/bun-runtime.js";

const script = fileURLToPath(new URL("../../scripts/session-stability-smoke.ts", import.meta.url));
const runtimes = [{ name: "Node", command: process.execPath, args: ["--import", "tsx", script] }];
const bun = findBunExecutable();
if (bun) runtimes.push({ name: "Bun", command: bun, args: ["run", script] });

it.each(runtimes)("$name keeps concurrent sessions alive through rotation and tool generation", async ({ command, args }) => {
  const { stdout } = await promisify(execFile)(command, args, { timeout: 45_000, windowsHide: true });
  expect(stdout).toContain("52 intact records, one archive");
  expect(stdout).toContain("fs.edit: estimated then exact TPS");
  expect(stdout).toContain("session stability passed:");
}, 50_000);

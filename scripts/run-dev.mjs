#!/usr/bin/env node

 // Prefer Bun for `npm run dev` so OpenTUI's native FFI loads.
 // Falls back to tsx with a clear warning when Bun is missing.
 
import { spawnSync, spawn } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, join, dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const extra = process.argv.slice(2);
const cwd = invocationDirectory();

function invocationDirectory() {
  const invokedFrom = process.env.INIT_CWD || process.env.npm_config_local_prefix || process.cwd();
  try {
    const dir = realpathSync.native(invokedFrom);
    if (dir.startsWith(root + sep) && statSync(dir).isDirectory()) return dir;
  } catch {}
  return root;
}

function findBun() {
  const fromEnv = process.env.BUN_INSTALL
    ? join(
        process.env.BUN_INSTALL,
        "bin",
        process.platform === "win32" ? "bun.exe" : "bun",
      )
    : undefined;
  const names = process.platform === "win32" ? ["bun.exe"] : ["bun"];
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  const candidates = [
    fromEnv,
    ...dirs.flatMap((d) => names.map((n) => join(d, n))),
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      accessSync(p, constants.X_OK);
      return p;
    } catch {
      /* next */
    }
  }
  return undefined;
}

const bun = findBun();
const entry = join(root, "src", "index.ts");

if (bun && process.env.CLAI_FORCE_NODE !== "1") {
  const result = spawnSync(bun, ["run", entry, ...extra], {
    stdio: "inherit",
    cwd,
    env: { ...process.env, PWD: cwd },
  });
  if (result.error) {
    console.error(`clai: could not start Bun: ${result.error.message}`);
  } else if (result.signal && ["SIGSEGV", "SIGILL", "SIGBUS", "SIGABRT"].includes(result.signal)) {
    console.error(`clai: Bun crashed (${result.signal}). Try bun run dev -- --classic and report the signal if it repeats.`);
  }
  process.exit(result.status ?? 1);
}

console.error(
  "warning: Bun not found — OpenTUI will not start under tsx/Node.\n" +
    "  Install Bun (https://bun.sh) then: npm run dev\n" +
    "  Or force classic REPL: npm run dev -- --classic\n" +
    "  Starting with tsx anyway…\n",
);

const child = spawn(
  process.platform === "win32" ? "npx.cmd" : "npx",
  ["tsx", entry, ...extra],
  {
    stdio: "inherit",
    cwd,
    env: { ...process.env, PWD: cwd },
    shell: process.platform === "win32",
  },
);
child.on("exit", (code) => process.exit(code ?? 1));
child.on("error", (error) => {
  console.error(`clai: could not start the Node development runner: ${error.message}`);
  process.exitCode = 1;
});

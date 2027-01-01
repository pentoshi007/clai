import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function launchWithBun(result: string, overrides: NodeJS.ProcessEnv = {}) {
  const root = await mkdtemp(join(tmpdir(), "clai-dev-launcher-"));
  roots.push(root);
  await mkdir(join(root, "bin"));
  const executable = join(root, "bin", process.platform === "win32" ? "bun.exe" : "bun");
  await writeFile(executable, "fixture");
  await chmod(executable, 0o700);
  const preload = join(root, "preload.mjs");
  await writeFile(preload, `
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    childProcess.spawnSync = (_, args, options) => {
      console.log(JSON.stringify([args.at(-1), options.cwd]));
      return ${result};
    };
    syncBuiltinESMExports();
  `);
  const script = fileURLToPath(new URL("../scripts/run-dev.mjs", import.meta.url));
  return spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, script, "-c"], {
    encoding: "utf8",
    timeout: 5_000,
    env: { ...process.env, INIT_CWD: "", npm_config_local_prefix: "", BUN_INSTALL: root, CLAI_FORCE_NODE: "0", ...overrides },
  });
}

describe("development launcher diagnostics", () => {
  it.each(["INIT_CWD", "npm_config_local_prefix"])("keeps the invoking subdirectory from %s for -c", async (key) => {
    const cwd = join(process.cwd(), "src", "session-runtime");
    const child = await launchWithBun("{ status: 0 }", { [key]: cwd });
    expect(child.status).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual(["-c", cwd]);
  });

  it("does not follow a stale package runner directory outside the checkout", async () => {
    const child = await launchWithBun("{ status: 0 }", { INIT_CWD: tmpdir() });
    expect(child.status).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual(["-c", process.cwd()]);
  });

  it.each([
    ['{ status: null, signal: "SIGSEGV" }', "Bun crashed (SIGSEGV)"],
    ['{ status: null, error: new Error("spawn Bun EACCES") }', "could not start Bun: spawn Bun EACCES"],
  ])("explains an abnormal child exit", async (result, expected) => {
    const child = await launchWithBun(result);
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(1);
    expect(child.stderr).toContain(expected);
  });
});

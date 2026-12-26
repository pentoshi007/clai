import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findExecutable } from "../src/os/command.js";
import { classifyShellCommand } from "../src/safety/shell-classification.js";
import { invalidateSkillIndex, loadSkill } from "../src/skills/registry.js";

it.each([
  "sh '/tmp/bundled skills/agent-browser/scripts/install-agent-browser.sh'",
  "& 'C:\\My Skills\\agent-browser\\scripts\\install-agent-browser.ps1'",
  "agent-browser install",
  '"$HOME/.local/bin/agent-browser" install --with-deps',
  '& "$HOME\\.local\\bin\\agent-browser.exe" install',
])("applies installation confirmation to %s", command => {
  expect(classifyShellCommand(command).level).toBe("confirm");
});

it("keeps version and help probes read-only", () => {
  expect(classifyShellCommand("agent-browser --version").level).toBe("safe");
  expect(classifyShellCommand("agent-browser --help").level).toBe("safe");
});

describe.skipIf(process.platform === "win32")("standalone setup without Node or npm", () => {
  let home: string;
  let bin: string;
  let cli: string;
  let script: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "agent browser setup "));
    vi.stubEnv("CLAI_DATA_DIR", join(home, "data"));
    vi.stubEnv("CLAI_SKILLS_PATH", "");
    vi.stubEnv("HOME", home);
    invalidateSkillIndex();
    const skill = await loadSkill("agent-browser", { cwd: home });
    script = join(skill!.meta.dir, "scripts", "install-agent-browser.sh");
    bin = join(home, "bin");
    cli = join(home, ".local", "bin", "agent-browser");
    await mkdir(bin);
    for (const tool of ["uname", "mkdir", "mktemp", "grep", "rm", "sha256sum", "shasum"]) {
      const source = await findExecutable(tool);
      if (source) await symlink(source, join(bin, tool));
    }
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    invalidateSkillIndex();
    await rm(home, { recursive: true, force: true });
  });

  function setup() {
    return spawnSync("/bin/sh", [script], { cwd: home, encoding: "utf8", env: { HOME: home, PATH: bin } });
  }

  it("rejects a bad download before extraction and removes its staging files", async () => {
    const stub = '#!/bin/sh\nwhile [ "$#" -gt 1 ] && [ "$1" != -o ]; do shift; done\nprintf bad > "$2"\n';
    await writeFile(join(bin, "curl"), stub, { mode: 0o700 });
    const result = setup();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("SHA-256 mismatch");
    expect(existsSync(cli)).toBe(false);
    expect(await readdir(join(home, ".local", "bin"))).toEqual([]);
  });

  it("reuses an existing executable without fetching or replacing anything", async () => {
    const installed = join(bin, "agent-browser");
    await symlink("/bin/sh", installed);
    const result = setup();
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(installed);
    expect(existsSync(cli)).toBe(false);
  });

  it("refuses to overwrite a non-executable per-user file", async () => {
    await mkdir(join(home, ".local", "bin"), { recursive: true });
    await writeFile(cli, "reserved");
    const result = setup();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Refusing to replace");
  });
});

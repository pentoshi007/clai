import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isLocalMac, platformSuites } from "../../scripts/platform-checks.mjs";
import { isFullSuite, parseArgs } from "../../scripts/run-tests.mjs";

describe("local macOS checks", () => {
  it("runs only on a Mac outside GitHub Actions, including local CI mode", () => {
    expect(isLocalMac("darwin", {})).toBe(true);
    expect(isLocalMac("darwin", { CI: "true" })).toBe(true);
    expect(isLocalMac("darwin", { GITHUB_ACTIONS: "true" })).toBe(false);
    expect(isLocalMac("win32", {})).toBe(false);
    expect(isLocalMac("linux", {})).toBe(false);
  });

  it("recognizes full host and deterministic runs with reporter and worker options", async () => {
    for (const args of [[], ["--host"], ["--reporter=dot", "--maxWorkers", "4"]]) {
      expect(await isFullSuite(parseArgs(args).forwarded)).toBe(true);
    }
  });

  it.each([
    ["file", ["test/mcp"]],
    ["name", ["-t", "checks"]],
    ["shard", ["--shard=1/4"]],
    ["changed", ["--changed"]],
    ["project", ["--project", "unit"]],
    ["exclusions", ["--exclude=test/rea/**"]],
    ["report merge", ["--mergeReports"]],
    ["help", ["--help"]],
  ] as const)("does not extend %s runs", async (_, args) => {
    expect(await isFullSuite([...args])).toBe(false);
  });
});

describe("platform suite coverage", () => {
  it.each(["darwin", "win32"])("keeps %s groups focused so they cannot trigger another full run", async platform => {
    const { host, canonical } = platformSuites(platform);
    expect(host[0]).toContain("--host");
    expect(host[0]).toContain("test/mcp");
    expect(canonical[0]).toContain("test/rea");
    expect(canonical[0]).toContain("test/ui-core/ui-selection.test.ts");
    expect(canonical[0]).toContain("test/ui-core/orchestration-modes.test.ts");
    expect(canonical[0]).toContain("test/app/session-subagent-auth.test.ts");
    expect(host[0]).toContain("test/session-runtime/view-manager.test.ts");
    if (platform === "win32") {
      expect(canonical[0]).toContain("test/classic/app/agent-tabs.test.ts");
      expect(canonical[0]).toContain("test/classic/no-opentui.test.ts");
      expect(canonical.flat().some(path => path.startsWith("test/tui-v2/"))).toBe(false);
    } else {
      expect(host[0]).toContain("test/classic");
      expect(canonical[0]).toContain("test/tui-v2/agent-tabs.test.ts");
      expect(canonical[0]).toContain("test/tui-v2/question-modal.test.ts");
      expect(canonical[0]).toContain("test/tui-v2/compacted-card-native.test.ts");
      expect(canonical[1]).toContain("test/tui-v2/presentation-native.test.ts");
    }
    for (const group of [...host, ...canonical]) {
      const { forwarded } = parseArgs(group);
      expect(await isFullSuite(forwarded)).toBe(false);
      for (const path of forwarded.filter((arg: string) => arg.startsWith("test/"))) {
        expect(existsSync(path), path).toBe(true);
      }
    }
  });

  it("keeps Mac tests out of Actions while retaining Windows checks and Darwin downloads", () => {
    const workflows = join(process.cwd(), ".github", "workflows");
    for (const file of readdirSync(workflows).filter(name => /\.ya?ml$/.test(name))) {
      const workflow = readFileSync(join(workflows, file), "utf8");
      expect(workflow, file).not.toMatch(/macos-(?:latest|\d+)|test:macos|platform-checks\.mjs macos/i);
    }
    const ci = readFileSync(join(workflows, "ci.yml"), "utf8");
    expect(ci).toContain("runs-on: windows-latest");
    expect(ci).toContain("platform-checks.mjs windows-host");
    expect(ci).toContain("platform-checks.mjs windows-canonical");
    const release = readFileSync(join(workflows, "release.yml"), "utf8");
    expect(release).toContain("- bun-darwin-arm64");
    expect(release).toContain("- bun-darwin-x64");
  });
});

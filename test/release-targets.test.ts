import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { nativePackages, parseReleaseTarget, releaseTargets, targetBuildArguments, targetNativePackages, verifyWindowsBundle } from "../scripts/release-targets.js";

describe("target-specific release bundles", () => {
  it.each(releaseTargets)("keeps only the native library %s can load", (target) => {
    const keep = targetNativePackages(target);
    const args = targetBuildArguments(target, "/output");
    for (const name of nativePackages) expect(args.includes(name)).toBe(!keep.includes(name));
    expect(args).toContain("--production");
    expect(args).toContain("--splitting");
    expect(args).toContain("react-devtools-core");
    expect(args).toContain(target);
    expect(args[1]).toBe("./src/index.ts");
    if (target.includes("linux")) {
      expect(keep).toEqual([`@opentui/core-linux-${target.split("-")[2]}`]);
      expect(args).toContain(`@opentui/core-linux-${target.split("-")[2]}-musl`);
    }
    if (target.includes("darwin")) expect(keep).toHaveLength(1);
    if (target.includes("windows")) {
      expect(keep).toHaveLength(0);
      expect(args).toContain("@opentui/core");
      expect(args).toContain("@opentui/react");
      expect(args).toContain('process.platform="win32"');
    }
  });

  it("bundles React and JSX in production mode through --production, never a bare NODE_ENV define", () => {
    for (const target of releaseTargets) {
      const args = targetBuildArguments(target, "/output");
      expect(args).toContain("--production");
      expect(args.some((arg) => arg.includes("NODE_ENV"))).toBe(false);
    }
  });

  it("rejects unsupported target input", () => {
    expect(() => parseReleaseTarget("bun-linux-something")).toThrow(/Unsupported/);
  });

  it("uses the same target configuration in local builds and CI", () => {
    const build = readFileSync("scripts/build.ts", "utf8");
    const workflow = readFileSync(".github/workflows/release.yml", "utf8");
    expect(build).toContain("targetBuildArguments");
    expect(workflow).toContain("bun run scripts/build.ts --target ${{ matrix.target }}");
    expect(workflow).not.toContain("Install all @opentui/core");
  });
});

describe("Windows bundle verification", () => {
  const classic = {
    "src/classic/bootstrap/start-classic.tsx": { imports: [] },
    "src\\classic\\bootstrap\\runtime-view.tsx": { imports: [] },
  };

  it("requires both Classic launch paths", () => {
    expect(() => verifyWindowsBundle(classic)).not.toThrow();
    expect(() => verifyWindowsBundle({})).toThrow(/missing.*start-classic/);
    expect(() => verifyWindowsBundle({ "src/classic/bootstrap/start-classic.tsx": { imports: [] } })).toThrow(/missing.*runtime-view/);
  });

  it.each([
    "src/tui-v2/bootstrap/start-tui-v2.ts",
    "src\\tui-v2\\bootstrap\\runtime-view.ts",
    "node_modules/@opentui/core/index.js",
    "node_modules\\@opentui\\core-win32-arm64\\libopentui.dll",
    "vendor/opentui.dll",
  ])("rejects bundled %s", (path) => {
    expect(() => verifyWindowsBundle({ ...classic, [path]: { imports: [] } })).toThrow(/includes OpenTUI/);
  });

  it.each([
    { path: "@opentui/react/jsx-runtime" },
    { path: "@opentui/core" },
    { original: "../tui-v2/bootstrap/runtime-view.js", path: "./runtime-view-hash.js" },
  ])("rejects unresolved or split imports: %j", (item) => {
    expect(() => verifyWindowsBundle({ ...classic, "src/index.ts": { imports: [item] } })).toThrow(/includes OpenTUI/);
  });
});

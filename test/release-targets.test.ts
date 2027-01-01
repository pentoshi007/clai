import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  NATIVE_LIBRARY_NAMESPACE,
  nativeLibraryFile,
  nativeLibraryModule,
  nativePackages,
  parseReleaseTarget,
  releaseTargets,
  stableNativeLibraryPlugin,
  targetBuildConfig,
  targetNativePackages,
  verifyProductionBundle,
  verifyStableNativeLibrary,
  verifyTargetBundle,
  verifyWindowsBundle,
} from "../scripts/release-targets.js";

function resolvedBy(target: (typeof releaseTargets)[number]): { path: string; namespace: string } | undefined {
  let resolved: { path: string; namespace: string } | undefined;
  stableNativeLibraryPlugin(target).setup({
    onResolve: (options, resolve) => {
      if (options.filter.test(targetNativePackages(target)[0]!)) resolved = resolve();
    },
    onLoad: () => undefined,
  });
  return resolved;
}

describe("target-specific release bundles", () => {
  it.each(releaseTargets)("keeps only the native library %s can load", (target) => {
    const keep = targetNativePackages(target);
    const config = targetBuildConfig(target, "/output");
    for (const name of nativePackages) expect(config.external.includes(name)).toBe(!keep.includes(name));
    expect(config.external).toContain("react-devtools-core");
    expect(config.entrypoints).toEqual([fileURLToPath(new URL("../src/index.ts", import.meta.url))]);
    expect(config.compile).toEqual({ target: target.endsWith("-x64") ? `${target}-baseline` : target, outfile: "/output" });
    expect(config.splitting).toBe(true);
    expect(config.metafile).toBe(true);
    if (target.includes("linux")) {
      expect(keep).toEqual([`@opentui/core-linux-${target.split("-")[2]}`]);
      expect(config.external).toContain(`@opentui/core-linux-${target.split("-")[2]}-musl`);
    }
    if (target.includes("darwin")) expect(keep).toHaveLength(1);
    if (target.includes("windows")) {
      expect(keep).toHaveLength(0);
      expect(config.external).toContain("@opentui/core");
      expect(config.external).toContain("@opentui/react");
      expect(config.define["process.platform"]).toBe('"win32"');
      expect(config.plugins).toHaveLength(0);
    }
  });

  it("builds React and the JSX transform for production", () => {
    for (const target of releaseTargets) {
      const config = targetBuildConfig(target, "/output");
      expect(config.minify).toBe(true);
      expect(config.jsx).toEqual({ development: false });
      expect(config.define["process.env.NODE_ENV"]).toBe('"production"');
    }
  });

  it("rejects bundles that still contain development React or JSX builds", () => {
    expect(() => verifyProductionBundle({ "node_modules/react/cjs/react.production.js": { imports: [] } })).not.toThrow();
    for (const path of [
      "node_modules/react/cjs/react.development.js",
      "node_modules/react-reconciler/cjs/react-reconciler.development.js",
      "node_modules/scheduler/cjs/scheduler.development.js",
      "node_modules/@opentui/react/jsx-dev-runtime.js",
    ]) {
      expect(() => verifyProductionBundle({ [path]: { imports: [] } })).toThrow(/development React/);
    }
  });

  it("rejects unsupported target input", () => {
    expect(() => parseReleaseTarget("bun-linux-something")).toThrow(/Unsupported/);
  });

  it("uses the same target configuration in local builds and CI", () => {
    const build = readFileSync("scripts/build.ts", "utf8");
    const workflow = readFileSync(".github/workflows/release.yml", "utf8");
    expect(build).toContain("targetBuildConfig");
    expect(build).toContain("verifyTargetBundle");
    expect(workflow).toContain("bun run scripts/build.ts --target ${{ matrix.target }}");
    expect(workflow).not.toContain("Install all @opentui/core");
  });

  it("keeps Bun's compile cache on the Windows runner's work drive so the baseline download can be moved into it", () => {
    const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
    const start = workflow.indexOf("- name: Standalone executable smoke");
    const end = workflow.indexOf("- name:", start + 1);
    const step = workflow.slice(start, end < 0 ? undefined : end);
    expect(step).toContain("bun run scripts/build.ts --target");
    expect(step).toContain("BUN_INSTALL_CACHE_DIR: ${{ runner.temp }}/bun-install-cache");
  });

  it("compiles inside its staging folder so Bun's leftover copy is removed with it", () => {
    const build = readFileSync("scripts/build.ts", "utf8");
    const staging = build.indexOf("process.chdir(staging)");
    expect(staging).toBeGreaterThan(-1);
    expect(staging).toBeLessThan(build.indexOf("await Bun.build("));
    expect(build.indexOf("process.chdir(origin)")).toBeLessThan(build.indexOf("await rm(staging"));
  });
});

describe("stable OpenTUI native library", () => {
  it.each(releaseTargets.filter((target) => !target.includes("windows")))("routes %s's native package through the stable loader", (target) => {
    const [specifier] = targetNativePackages(target);
    expect(resolvedBy(target)).toEqual({ path: specifier, namespace: NATIVE_LIBRARY_NAMESPACE });
    expect(nativeLibraryFile(target)).toMatch(new RegExp(`node_modules[\\\\/]@opentui[\\\\/]core-${target.split("-")[1]}-${target.split("-")[2]}[\\\\/]libopentui\\.(so|dylib)$`));
  });

  it("embeds the library file and materializes it with its build digest", () => {
    const module = nativeLibraryModule("/repo/node_modules/@opentui/core-linux-x64/libopentui.so", "abc123");
    expect(module).toContain('import embedded from "/repo/node_modules/@opentui/core-linux-x64/libopentui.so" with { type: "file" };');
    expect(module).toMatch(/import \{ stableOpenTuiLibrary \} from ".*src[\\/]+os[\\/]+opentui-native\.ts";/);
    expect(module).toContain('export default stableOpenTuiLibrary(embedded, "libopentui.so", "abc123");');
  });

  it("requires the stable loader and rejects the temp-extracting platform module", () => {
    const routed = { [`${NATIVE_LIBRARY_NAMESPACE}:@opentui/core-linux-x64`]: { imports: [] } };
    expect(() => verifyStableNativeLibrary("bun-linux-x64", routed)).not.toThrow();
    expect(() => verifyStableNativeLibrary("bun-linux-x64", {})).toThrow(/stable native library/);
    expect(() => verifyStableNativeLibrary("bun-linux-x64", {
      ...routed,
      "node_modules/@opentui/core-linux-x64/index.bun.js": { imports: [] },
    })).toThrow(/still includes/);
  });

  it("applies the Windows and production checks per target", () => {
    const classic = {
      "src/classic/bootstrap/start-classic.tsx": { imports: [] },
      "src/classic/bootstrap/runtime-view.tsx": { imports: [] },
    };
    expect(() => verifyTargetBundle("bun-windows-x64", classic)).not.toThrow();
    expect(() => verifyTargetBundle("bun-windows-x64", { ...classic, "node_modules/react/cjs/react.development.js": { imports: [] } })).toThrow(/development React/);
    expect(() => verifyTargetBundle("bun-darwin-arm64", classic)).toThrow(/stable native library/);
  });

  it("verifies bundles whose input paths are relative to the staging folder the build runs in", () => {
    const staged = (path: string): string => `../../../../repo/${path}`;
    const classic = {
      [staged("src/classic/bootstrap/start-classic.tsx")]: { imports: [] },
      [staged("src/classic/bootstrap/runtime-view.tsx")]: { imports: [] },
    };
    expect(() => verifyTargetBundle("bun-windows-x64", classic)).not.toThrow();
    expect(() => verifyTargetBundle("bun-windows-x64", { ...classic, [staged("node_modules/react/cjs/react.development.js")]: { imports: [] } })).toThrow(/development React/);
    expect(() => verifyTargetBundle("bun-windows-x64", { ...classic, [staged("src/tui-v2/app/App.tsx")]: { imports: [] } })).toThrow(/includes OpenTUI/);
    const routed = { [`${NATIVE_LIBRARY_NAMESPACE}:@opentui/core-linux-x64`]: { imports: [] } };
    expect(() => verifyTargetBundle("bun-linux-x64", routed)).not.toThrow();
    expect(() => verifyTargetBundle("bun-linux-x64", { ...routed, [staged("node_modules/@opentui/core-linux-x64/index.bun.js")]: { imports: [] } })).toThrow(/still includes/);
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

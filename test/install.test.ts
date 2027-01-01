import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { bundledBunPackage as postinstallBunPackage, shouldSkipBunInstall } from "../bin/postinstall-policy.mjs";
import { bundledBunPackage, findBunExecutable } from "../src/os/bun-runtime.js";

const manifest = JSON.parse(readFileSync(resolve(__dirname, "../package.json"), "utf8")) as { optionalDependencies: Record<string, string> };
const hosts = ["darwin", "linux"] as const;
const arches = ["arm64", "x64"] as const;

describe("postinstall Bun policy", () => {
  it("skips Bun setup on Windows", () => {
    expect(shouldSkipBunInstall("win32")).toBe(true);
  });

  it("keeps Bun setup enabled on supported OpenTUI hosts", () => {
    expect(shouldSkipBunInstall("darwin")).toBe(false);
    expect(shouldSkipBunInstall("linux")).toBe(false);
  });

  it("gates every Bun install and warning path", () => {
    const postinstall = readFileSync(resolve(__dirname, "../bin/postinstall.mjs"), "utf8");
    expect(postinstall).toContain("shouldSkipBunInstall");
    expect(postinstall).toContain("!skipBunInstall");
  });
});

describe("Bun bundled with the npm package", () => {
  it("picks the same Bun package in postinstall and at runtime", () => {
    for (const platform of [...hosts, "win32", "freebsd"] as const) {
      for (const arch of [...arches, "ia32"]) expect(postinstallBunPackage(platform, arch)).toBe(bundledBunPackage(platform, arch));
    }
  });

  it("uses the baseline x64 build so CPUs without AVX2 can start OpenTUI", () => {
    expect(bundledBunPackage("linux", "x64")).toBe("@oven/bun-linux-x64-baseline");
    expect(bundledBunPackage("darwin", "x64")).toBe("@oven/bun-darwin-x64-baseline");
    expect(bundledBunPackage("linux", "arm64")).toBe("@oven/bun-linux-aarch64");
    expect(bundledBunPackage("win32", "x64")).toBeUndefined();
  });

  it("declares every bundled Bun as an optional dependency pinned to the Bun used for releases", () => {
    const workflow = readFileSync(resolve(__dirname, "../.github/workflows/release.yml"), "utf8");
    const releaseBun = /bun-version:\s*([\d.]+)/.exec(workflow)?.[1];
    const bundled = hosts.flatMap((platform) => arches.map((arch) => bundledBunPackage(platform, arch)!));
    expect(Object.keys(manifest.optionalDependencies).filter((name) => name.startsWith("@oven/")).sort()).toEqual([...bundled].sort());
    for (const name of bundled) expect(manifest.optionalDependencies[name]).toBe(releaseBun);
  });

  it("prefers the bundled Bun over any other installation", () => {
    const name = bundledBunPackage();
    const manifestPath = name ? join(__dirname, "../node_modules", name, "package.json") : undefined;
    if (!manifestPath || !existsSync(manifestPath)) return;
    const expected = join(dirname(createRequire(import.meta.url).resolve(`${name}/package.json`)), "bin", "bun");
    expect(findBunExecutable()).toBe(expected);
  });
});

describe("phase 11 — install scripts verify SHA256", () => {
  const sh = readFileSync(
    resolve(__dirname, "../install/install.sh"),
    "utf8",
  );
  const ps1 = readFileSync(
    resolve(__dirname, "../install/install.ps1"),
    "utf8",
  );

  it("install.sh fetches a .sha256 sidecar and aborts on mismatch", () => {
    expect(sh).toMatch(/\.sha256/);
    expect(sh).toMatch(/Checksum mismatch/);
    expect(sh).toMatch(/CLAI_SKIP_CHECKSUM/);
    // sha256sum or shasum -a 256 must be invoked
    expect(sh).toMatch(/sha256sum|shasum -a 256/);
  });

  it("install.ps1 fetches a .sha256 sidecar and aborts on mismatch", () => {
    expect(ps1).toMatch(/\.sha256/);
    expect(ps1).toMatch(/Checksum mismatch/);
    expect(ps1).toMatch(/CLAI_SKIP_CHECKSUM/);
    expect(ps1).toMatch(/Get-FileHash/);
  });
});

describe("phase 11 — release workflow publishes .sha256 sidecars", () => {
  const yaml = readFileSync(
    resolve(__dirname, "../.github/workflows/release.yml"),
    "utf8",
  );

  it("release workflow computes a SHA256 sidecar per binary", () => {
    expect(yaml).toMatch(/sha256sum/i);
    expect(yaml).toMatch(/\.sha256/);
  });
});

describe("phase 11 — manifests align with package version", () => {
  const pkg = JSON.parse(
    readFileSync(resolve(__dirname, "../package.json"), "utf8"),
  ) as { version: string };

  it("Homebrew formula lists the package version", () => {
    const rb = readFileSync(
      resolve(__dirname, "../manifests/homebrew/clai.rb"),
      "utf8",
    );
    expect(rb).toContain(`version "${pkg.version}"`);
  });

  it.each([["64bit", "x64"], ["arm64", "arm64"]])("Scoop selects native %s releases and checksums", (key, arch) => {
    const json = JSON.parse(readFileSync(resolve(__dirname, "../manifests/scoop/clai.json"), "utf8"));
    expect(json.version).toBe(pkg.version);
    const file = `clai-bun-windows-${arch}.exe`;
    expect(json.architecture[key].url).toContain(`/v${pkg.version}/${file}#/clai.exe`);
    expect(json.autoupdate.architecture[key].url).toContain(`/v$version/${file}#/clai.exe`);
    expect(json.autoupdate.architecture[key].hash.url).toContain(`/v$version/${file}.sha256`);
  });
});

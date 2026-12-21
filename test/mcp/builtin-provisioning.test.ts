import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserCandidates, browserPath } from "../../src/mcp/builtins/browser.js";
import { ensureDirectory, fileDigest } from "../../src/mcp/builtins/cache.js";
import { nativeAsset } from "../../src/mcp/builtins/native.js";
import { builtinEnvironment, localOrigin } from "../../src/mcp/builtins/servers.js";
import { McpRuntime } from "../../src/mcp/runtime.js";
import lock from "../../src/mcp/builtins/browser-lock.json" with { type: "json" };

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "clai MCP first use "));
  vi.stubEnv("CLAI_DATA_DIR", root);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { force: true, recursive: true, maxRetries: 3 });
});

it.each([
  ["darwin", "x64", "darwin-amd64", "macos.tar.gz"],
  ["darwin", "arm64", "darwin-arm64", "macos.tar.gz"],
  ["linux", "x64", "linux-amd64", "linux64.tar.gz"],
  ["linux", "arm64", "linux-arm64", "linux-aarch64.tar.gz"],
  ["win32", "x64", "windows-amd64.exe", "win64.zip"],
  ["win32", "arm64", "windows-arm64.exe", "win-aarch64.zip"],
] as const)("pins both native downloads on %s %s", (platform, arch, caidoFile, geckoFile) => {
  const caido = nativeAsset("caido", platform, arch);
  const gecko = nativeAsset("geckodriver", platform, arch);
  expect(caido.url).toBe(`https://github.com/c0tton-fluff/caido-mcp-server/releases/download/${caido.version}/caido-mcp-server-${caidoFile}`);
  expect(gecko.url).toBe(`https://github.com/mozilla/geckodriver/releases/download/${gecko.version}/geckodriver-${gecko.version}-${geckoFile}`);
  for (const asset of [caido, gecko]) {
    expect(asset.name.endsWith(".exe")).toBe(platform === "win32");
    expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(asset.binary).toMatch(/^[0-9a-f]{64}$/);
  }
});

it("rejects unsupported releases and requires integrity pins for both npm dependency trees", () => {
  expect(() => nativeAsset("caido", "freebsd", "x64")).toThrow("freebsd/x64");
  expect(() => nativeAsset("geckodriver", "linux", "arm")).toThrow("linux/arm");
  for (const [path, pkg] of Object.entries(lock.packages)) {
    if (!path) continue;
    expect(pkg).toMatchObject({ resolved: expect.stringMatching(/^https:\/\/registry\.npmjs\.org\//), integrity: expect.stringMatching(/^sha512-/) });
  }
});

it("finds common browser locations and honors explicit executable paths with spaces", async () => {
  const app = join(root, "test browser");
  await writeFile(app, "fixture", { mode: 0o700 });
  expect(await browserPath("chrome", { CLAI_CHROME_PATH: app })).toBe(app);
  await expect(browserPath("firefox", { CLAI_FIREFOX_PATH: root })).rejects.toThrow("CLAI_FIREFOX_PATH");
  await expect(browserPath("chrome", { CLAI_CHROME_PATH: "relative" })).rejects.toThrow("absolute");
  expect(browserCandidates("chrome", "win32", { ProgramFiles: "C:\\Program Files" })).toContain("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe");
  expect(browserCandidates("firefox", "win32", { LOCALAPPDATA: "D:\\Apps" })).toContain("D:\\Apps\\Mozilla Firefox\\firefox.exe");
  if (process.platform !== "win32") {
    expect(browserCandidates("chrome", "linux", {})).toContain("/usr/bin/chromium");
    expect(browserCandidates("firefox", "darwin", {})).toContain("/Applications/Firefox.app/Contents/MacOS/firefox");
  }
});

it("does not pass provider credentials, proxy keys, or Node injection settings to browsers", () => {
  expect(builtinEnvironment({ Path: "test", HOME: root, NODE_OPTIONS: "ignored", NODE_PATH: root,
    CAIDO_ACCESS_TOKEN: "secret", ZAP_MCP_KEY: "secret", OPENAI_API_KEY: "secret", SystemRoot: "win" }))
    .toEqual({ PATH: "test", HOME: root, SystemRoot: "win" });
});

it("permits only local HTTP(S) origins without credentials, paths or malformed ports", () => {
  expect(localOrigin("URL", "https://localhost:8282/")).toBe("https://localhost:8282");
  expect(localOrigin("URL", "http://[::1]:8080")).toBe("http://[::1]:8080");
  for (const value of ["not a URL", "file:///etc", "https://localhost.test", "https://key@localhost", "http://127.0.0.1/?k=v",
    "http://localhost/#x", "http://localhost/reports", "http://localhost:99999", "http://localhost:0"]) {
    expect(() => localOrigin("URL", value)).toThrow("loopback");
  }
});

it("fails before provisioning for invalid paths and unsuitable local credentials", async () => {
  const env = { CLAI_CHROME_PATH: root, CAIDO_ACCESS_TOKEN: "caido_cloud_fixture", ZAP_MCP_KEY: "bad\nkey" };
  const runtime = new McpRuntime({ managerOptions: { discovery: { workspaceFolder: root, homeDir: root, env } } });
  try {
    expect((await runtime.agentEnable("chrome")).output).toContain("CLAI_CHROME_PATH");
    const failure = await runtime.agentEnable("caido");
    expect(failure.output).toContain("local CAIDO_ACCESS_TOKEN");
    expect(failure.output).not.toContain(env.CAIDO_ACCESS_TOKEN);
    expect((await runtime.agentEnable("zap")).output).toContain("ZAP_MCP_KEY");
    expect(await readdir(root)).toEqual([]);
  } finally {
    await runtime.closeAll();
  }
});

it("coalesces concurrent installs, rejects corruption and cleans staging after failure and cancellation", async () => {
  const cache = join(root, "cache");
  const dest = join(cache, "package");
  const binary = (dir: string) => join(dir, "program");
  await mkdir(dest, { recursive: true });
  await writeFile(binary(dest), "old");
  const expected = "2689367b205c16ce32ed4200942b8b8b1e262dfc70d9bc9fbc77c49699a4f1df";
  const ready = async (dir: string) => await fileDigest(binary(dir)) === expected;
  const controller = new AbortController();
  const setup = (install: (dir: string) => Promise<void>) => ensureDirectory(dest, ready, install, controller.signal);
  await expect(setup((dir) => writeFile(binary(dir), "invalid"))).rejects.toThrow("failed verification");
  expect(await readFile(binary(dest), "utf8")).toBe("old");
  const install = vi.fn((dir: string) => writeFile(binary(dir), "ok"));
  await Promise.all([setup(install), setup(install), setup(install)]);
  await setup(install);
  expect(install).toHaveBeenCalledOnce();
  await writeFile(binary(dest), "broken");
  await expect(setup(async (dir) => {
    await install(dir);
    controller.abort(new Error("cancelled"));
  })).rejects.toThrow("cancelled");
  expect(await readFile(binary(dest), "utf8")).toBe("broken");
  expect(await readdir(cache)).toEqual(["package"]);
});

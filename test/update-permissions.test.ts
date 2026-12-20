import { createHash } from "node:crypto";
import { accessSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installDirectBinary, writableDirectory } from "../src/commands/update/native.js";
import { installViaPackageManager } from "../src/commands/update/package-managers.js";
import { runUpdateCommand } from "../src/commands/update/process.js";
import { stageWindowsUpdate } from "../src/commands/update/windows-stage.js";

vi.mock("../src/commands/update/windows-stage.js", () => ({ stageWindowsUpdate: vi.fn() }));
vi.mock("../src/commands/update/process.js", async (original) => ({ ...await original<typeof import("../src/commands/update/process.js")>(), runUpdateCommand: vi.fn() }));

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, accessSync: vi.fn(actual.accessSync), writeFileSync: vi.fn(actual.writeFileSync) };
});
afterEach(() => vi.restoreAllMocks());

describe("Windows installation directory permission checks", () => {
  it("rejects an ACL-restricted directory even if fs.access reports access", () => {
    vi.mocked(accessSync).mockImplementation(() => {});
    vi.mocked(writeFileSync).mockImplementationOnce(() => { throw Object.assign(new Error("ACL denied"), { code: "EACCES" }); });
    expect(writableDirectory("C:\\Program Files\\clai", "win32")).toBe(false);
    expect(accessSync).not.toHaveBeenCalled();
  });
  it("probes a writable directory and leaves no probe behind", () => {
    const root = mkdtempSync(join(tmpdir(), "clai-permission-test-"));
    try {
      expect(writableDirectory(root, "win32")).toBe(true);
      expect(readdirSync(root)).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

async function denyWrites(directory: string): Promise<void> {
  const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
  vi.mocked(writeFileSync).mockImplementation((path, data, options) => {
    if (typeof path === "string" && dirname(path) === directory && basename(path).startsWith(".clai-write-probe-")) {
      throw Object.assign(new Error("ACL denied"), { code: "EACCES" });
    }
    fs.writeFileSync(path, data, options);
  });
}

describe("Windows install authorization routing", () => {
  const platform = process.platform;
  let root: string;
  const requestSecret = vi.fn();
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "clai-permission-route-")));
    Object.defineProperty(process, "platform", { value: "win32" });
    vi.mocked(stageWindowsUpdate).mockResolvedValue("receipt.json");
    vi.mocked(runUpdateCommand).mockResolvedValue("9.9.9");
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: platform });
    rmSync(root, { recursive: true, force: true });
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });
  it.each([true, false])("stages only a verified native binary and never asks for sudo (protected=%s)", async (protectedDir) => {
    const destination = join(root, "clai.exe");
    writeFileSync(destination, "previous");
    const digest = createHash("sha256").update("new").digest("hex");
    vi.stubGlobal("fetch", async (url: string) => new Response(url.endsWith(".sha256") ? digest : "new"));
    if (protectedDir) await denyWrites(root);
    const result = await installDirectBinary({ method: { type: "binary", detail: "fixture", executablePath: destination }, version: "9.9.9", requestSecret, stdio: "inherit" });
    expect(result).toMatchObject({ outcome: "staged", statusFile: "receipt.json" });
    expect(runUpdateCommand).toHaveBeenCalledOnce();
    expect(runUpdateCommand).toHaveBeenCalledBefore(vi.mocked(stageWindowsUpdate));
    expect(stageWindowsUpdate).toHaveBeenCalledWith(expect.objectContaining({ kind: "binary", destination, digest }), expect.anything(), protectedDir);
    expect(readFileSync(destination, "utf8")).toBe("previous");
    expect(requestSecret).not.toHaveBeenCalled();
  });
  it.each([["global", true], ["local", false]] as const)("requests UAC for protected npm launchers only in %s scope", async (scope, elevated) => {
    const packageRoot = join(root, "node_modules", "@pentoshi", "clai");
    mkdirSync(packageRoot, { recursive: true });
    await denyWrites(root);
    await installViaPackageManager({ method: { type: "npm", detail: "fixture", prefix: root, scope, packageRoot, managerPath: process.execPath, runtimePath: process.execPath }, version: "9.9.9", requestSecret });
    expect(stageWindowsUpdate).toHaveBeenCalledWith(expect.objectContaining({ kind: "commands" }), expect.anything(), elevated);
    expect(runUpdateCommand).not.toHaveBeenCalled();
    expect(requestSecret).not.toHaveBeenCalled();
  });
});

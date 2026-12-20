import { EventEmitter } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PerformUpdateOptions } from "../src/commands/update-install.js";

interface SpawnCall {
  readonly cmd: string;
  readonly args: readonly string[];
  readonly stdio: unknown;
  readonly detached: boolean;
}

const calls: SpawnCall[] = [];
let exitStatus = 0;
let stdinText = "";
let replaced = false;

vi.mock("node:child_process", () => ({
  spawn: (cmd: string, args: readonly string[], options: { stdio: unknown; detached: boolean }) => {
    calls.push({ cmd, args, stdio: options.stdio, detached: options.detached });
    const child = Object.assign(new EventEmitter(), {
      kill: () => {},
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      stdin: Object.assign(new EventEmitter(), {
        write: (data: string) => { stdinText += data; },
        end: (data?: string) => { stdinText += data ?? ""; },
      }),
    });
    setTimeout(() => {
      if (cmd === "sudo") {
        if (exitStatus === 0 && args.includes("clai-update")) {
          writeFileSync(args.at(-1)!, readFileSync(args.at(-2)!));
          replaced = true;
        }
        child.emit("close", exitStatus);
        return;
      }
      child.stdout.emit("data", Buffer.from("4.6.1\n"));
      child.emit("close", 0);
    }, 0);
    return child;
  },
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    accessSync: vi.fn(),
    renameSync: vi.fn(actual.renameSync),
  };
});

vi.mock("../src/tools/sudo-session.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/tools/sudo-session.js")>();
  return { ...actual, obtainSudoPassword: vi.fn() };
});

async function obtainMock() {
  const mod = await import("../src/tools/sudo-session.js");
  return vi.mocked(mod.obtainSudoPassword);
}

async function accessMock() {
  const mod = await import("node:fs");
  return vi.mocked(mod.accessSync);
}

async function renameMock() {
  const mod = await import("node:fs");
  return vi.mocked(mod.renameSync);
}

const ASSET = "clai-bun-darwin-arm64";
const PAYLOAD = Buffer.from("new-clai-binary");

let root = "";
let execPath = "";
const streams = [process.stdin, process.stderr] as const;
const originalTty = streams.map((stream) => Object.getOwnPropertyDescriptor(stream, "isTTY"));

function terminal(stdin: boolean, stderr: boolean): void {
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: stdin });
  Object.defineProperty(process.stderr, "isTTY", { configurable: true, value: stderr });
}

async function runInstall(
  stdio: "inherit" | "pipe",
  extra?: Partial<PerformUpdateOptions>,
) {
  const { installDirectBinary, currentPlatformTarget } =
    await import("../src/commands/update-install.js");
  return installDirectBinary({
    version: "4.6.1",
    method: { type: "binary", detail: "fixture" },
    target: currentPlatformTarget("darwin", "arm64"),
    execPath,
    stdio,
    log: () => {},
    ...extra,
  });
}

beforeEach(async () => {
  calls.length = 0;
  exitStatus = 0;
  stdinText = "";
  replaced = false;
  (await obtainMock()).mockReset();
  if (process.getuid) vi.spyOn(process, "getuid").mockReturnValue(1000);
  (await accessMock()).mockImplementation(() => {
    const error = new Error("permission denied") as NodeJS.ErrnoException;
    error.code = "EACCES";
    throw error;
  });
  root = realpathSync(mkdtempSync(join(tmpdir(), "clai-escalation-")));
  const lockedDir = join(root, "bin");
  execPath = join(lockedDir, "clai");
  mkdirSync(lockedDir);
  writeFileSync(execPath, "old", { mode: 0o755 });
  const rename = await renameMock();
  const realRename = rename.getMockImplementation()!;
  rename.mockImplementation((from, to) => {
    if (to !== execPath) return realRename(from, to);
    const error = new Error("permission denied") as NodeJS.ErrnoException;
    error.code = "EACCES";
    throw error;
  });

  const { createHash } = await import("node:crypto");
  const digest = createHash("sha256").update(PAYLOAD).digest("hex");
  vi.stubGlobal("fetch", async (input: unknown) => {
    const url = String(input);
    if (url.endsWith(".sha256")) {
      return new Response(`${digest}  ${ASSET}\n`, { status: 200 });
    }
    return new Response(new Uint8Array(PAYLOAD), {
      status: 200,
      headers: { "content-length": String(PAYLOAD.byteLength) },
    });
  });
});

afterEach(() => {
  streams.forEach((stream, index) => {
    const descriptor = originalTty[index];
    if (descriptor) Object.defineProperty(stream, "isTTY", descriptor);
    else Reflect.deleteProperty(stream, "isTTY");
  });
  expect(readFileSync(execPath, "utf8")).toBe(replaced ? PAYLOAD.toString() : "old");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

describe("terminal authorization during clai update", () => {
  it("lets sudo own the terminal only for the verified replacement", async () => {
    terminal(true, true);
    const log = vi.fn();
    const result = await runInstall("inherit", { log });
    expect(result).toMatchObject({ outcome: "applied", installedVersion: "4.6.1" });
    expect(calls).toHaveLength(3);
    expect(calls[0]?.args).toEqual(["--version"]);
    expect(calls[1]).toMatchObject({ cmd: "sudo", stdio: "inherit", detached: false });
    expect(calls[1]?.args.slice(0, 3)).toEqual(["--", "sh", "-c"]);
    expect(calls[1]?.args.at(-1)).toBe(execPath);
    expect(calls[2]).toMatchObject({ cmd: execPath, args: ["--version"], detached: true });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("sudo may ask"));
    expect(await obtainMock()).not.toHaveBeenCalled();
    expect(stdinText).toBe("");
  });

  it("uses the same terminal for a protected global manager, not for version verification", async () => {
    terminal(true, true);
    const { installViaPackageManager } = await import("../src/commands/update-install.js");
    await installViaPackageManager({
      stdio: "inherit", version: "4.6.1",
      method: { type: "npm", scope: "global", detail: "fixture", prefix: root, packageRoot: join(root, "clai"), managerPath: process.execPath, runtimePath: process.execPath },
    });
    expect(calls[0]).toMatchObject({ cmd: "sudo", stdio: "inherit", detached: false });
    expect(calls[0]?.args.slice(0, 2)).toEqual(["--", "env"]);
    expect(calls[0]?.args).toContain(root);
    expect(calls[1]).toMatchObject({ cmd: process.execPath, detached: true });
    expect(stdinText).toBe("");
  });

  it("does not retry a denied terminal request or suggest rerunning the CLI as root", async () => {
    terminal(true, true);
    exitStatus = 1;
    const result = runInstall("inherit");
    await expect(result).rejects.toThrow(/could not replace.*status 1/);
    await expect(result).rejects.not.toThrow(/sudo clai update/);
    expect(calls.filter((call) => call.cmd === "sudo")).toHaveLength(1);
  });
});

describe("updates without a usable terminal", () => {
  it.each([
    ["pipe", true, true], ["inherit", false, true], ["inherit", true, false], ["inherit", false, false],
  ] as const)("does not prompt with stdio=%s stdin=%s stderr=%s", async (stdio, stdin, stderr) => {
    terminal(stdin, stderr);
    exitStatus = 1;
    const result = runInstall(stdio);
    await expect(result).rejects.toThrow(/interactive terminal.*\/update/);
    await expect(result).rejects.not.toThrow(/sudo clai update/);
    const sudo = calls.find((call) => call.cmd === "sudo");
    expect(sudo?.args[0]).toBe("-n");
    expect(sudo?.stdio).toEqual(["ignore", "pipe", "pipe"]);
  });

  it("completes the install when a cached sudo timestamp lets the move succeed", async () => {
    exitStatus = 0;
    const result = await runInstall("pipe");
    expect(result.ok).toBe(true);
    expect(result.needsRestart).toBe(true);
    expect(calls.some((call) => call.cmd === "sudo")).toBe(true);
  });
});

describe("escalation timeout", () => {
  it("caps the non-interactive wait far below the interactive prompt budget", async () => {
    const mod = await import("../src/commands/update-install.js");
    expect(mod.ELEVATION_TIMEOUT_MS).toBeLessThanOrEqual(30_000);
  });
});

describe("secret-modal password elevation", () => {
  it("moves the binary with sudo -S using the prompted password", async () => {
    const obtain = await obtainMock();
    obtain.mockResolvedValue({
      status: "granted",
      password: "hunter2",
      fromCache: false,
    });
    const result = await runInstall("pipe", {
      requestSecret: async () => "hunter2",
    });
    expect(result.ok).toBe(true);
    expect(obtain).toHaveBeenCalledTimes(1);
    const promptRequest = obtain.mock.calls[0]?.[0];
    expect(promptRequest?.title).toBe("Administrator access");
    expect(promptRequest?.operation).toMatchObject({
      name: "clai.update",
      args: { destination: execPath, elevation: "sudo" },
    });
    const sudo = calls.find((call) => call.cmd === "sudo");
    expect(sudo).toBeDefined();
    expect(sudo?.args.slice(0, 6)).toEqual(["-S", "-p", "", "--", "sh", "-c"]);
    expect(sudo?.args[6]).toContain("mktemp");
    expect(sudo?.args[6]).toContain("install -m 755");
    expect(sudo?.args[sudo.args.length - 1]).toBe(execPath);
    expect(sudo?.args.some((arg) => arg.includes("hunter2"))).toBe(false);
    expect(stdinText).toBe("hunter2\n");
  });

  it("cancels before downloading when the password prompt is dismissed", async () => {
    const obtain = await obtainMock();
    obtain.mockResolvedValue({ status: "cancelled" });
    let fetchCalls = 0;
    vi.stubGlobal("fetch", async () => {
      fetchCalls += 1;
      throw new Error("fetch must not run after cancellation");
    });
    await expect(
      runInstall("pipe", { requestSecret: async () => undefined }),
    ).rejects.toThrow(/update cancelled/);
    expect(fetchCalls).toBe(0);
    expect(calls.some((call) => call.cmd === "sudo")).toBe(false);
  });

  it("uses the masked prompt when replacement fails despite a writable directory", async () => {
    terminal(true, true);
    (await accessMock()).mockImplementation(() => {});
    const obtain = await obtainMock();
    obtain.mockResolvedValue({ status: "granted", password: "fixture-value", fromCache: false });
    await runInstall("pipe", { requestSecret: async () => "fixture-value" });
    expect(obtain).toHaveBeenCalledOnce();
    expect(calls.find((call) => call.cmd === "sudo")?.stdio).toEqual(["pipe", "pipe", "pipe"]);
    expect(stdinText).toBe("fixture-value\n");
  });
});

describe("secret-modal failures", () => {
  it("reports authentication failure instead of retrying forever", async () => {
    const obtain = await obtainMock();
    obtain.mockResolvedValue({
      status: "failed",
      detail: "3 incorrect password attempts",
    });
    await expect(
      runInstall("pipe", { requestSecret: async () => "hunter2" }),
    ).rejects.toThrow(/sudo authentication failed/);
    expect(calls.some((call) => call.cmd === "sudo")).toBe(false);
  });

  it("reports a failed elevated move without dropping into a terminal prompt", async () => {
    const obtain = await obtainMock();
    obtain.mockResolvedValue({
      status: "granted",
      password: "hunter2",
      fromCache: false,
    });
    exitStatus = 1;
    await expect(
      runInstall("pipe", { requestSecret: async () => "hunter2" }),
    ).rejects.toThrow(/could not replace.*status 1/);
    const sudo = calls.find((call) => call.cmd === "sudo");
    expect(sudo?.args.slice(0, 6)).toEqual(["-S", "-p", "", "--", "sh", "-c"]);
    expect(sudo?.args[6]).toContain("mktemp");
    expect(sudo?.args[6]).toContain("install -m 755");
  });

  it("passes a pre-supplied cancelled auth outcome through the replace stage", async () => {
    const obtain = await obtainMock();
    await expect(
      runInstall("pipe", { elevation: { auth: { status: "cancelled" } } }),
    ).rejects.toThrow(/update cancelled/);
    expect(obtain).not.toHaveBeenCalled();
    expect(calls.some((call) => call.cmd === "sudo")).toBe(false);
  });
});

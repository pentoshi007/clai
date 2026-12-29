import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachChrome, browserDoctor, fillAuthenticator } from "../src/browser/agent-browser.js";
import { currentCode } from "../src/browser/authenticator.js";
import { chromeRoot, hostHints, parseEndpoint } from "../src/browser/chrome.js";
import { classifyShellCommand } from "../src/safety/shell-classification.js";

const launch = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(), spawnSync: launch,
}));
vi.mock("../src/os/command.js", () => ({ findExecutableSync: () => "agent-browser" }));

const id = "clai-123456789abc";
const host = "login.example.test";
const seed = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const endpoint = "ws://127.0.0.1:45678/devtools/browser/unique";
const marker = "45678\n/devtools/browser/unique";
let home: string;
let root: string;
let key: string;

function response(...results: unknown[]) {
  return { status: 0, stdout: JSON.stringify(results.map(result => ({ success: true, result }))) };
}

function verified(path: string | null, lastId = "own") {
  return response({ url: "chrome://version/", targetId: "own" }, {}, { result: path }, { url: "about:blank", targetId: lastId });
}

function active(url = `https://${host}/login`, cdpUrl = endpoint) {
  launch.mockReturnValueOnce({ status: 0, stdout: "agent-browser 0.45.1" });
  launch.mockReturnValueOnce({ status: 0, stdout: JSON.stringify({ success: true, data: { cdpUrl } }) });
  launch.mockReturnValueOnce(response({ url }));
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "clai-browser-test-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("LOCALAPPDATA", home);
  vi.stubEnv("CHROME_CONFIG_HOME", home);
  for (const name of Object.keys(process.env).filter(key => key.startsWith("AGENT_BROWSER_"))) vi.stubEnv(name, undefined);
  vi.spyOn(process, "cwd").mockReturnValue(home);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  root = chromeRoot(process.platform, home, process.env);
  mkdirSync(join(root, "Default"), { recursive: true });
  writeFileSync(join(root, "DevToolsActivePort"), marker);
  mkdirSync(join(home, "agent-totp"), { mode: 0o700 });
  key = join(home, "agent-totp", host);
  writeFileSync(key, seed, { mode: 0o600 });
  launch.mockReset().mockImplementation((_exe: string, args: string[]) => {
    if (args[0] === "--version") return { status: 0, stdout: "agent-browser 0.45.1\n" };
    return verified(join(root, "Default"));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { force: true, recursive: true });
});

describe("same-profile attachment", () => {
  it("uses a unique pinned session per agent and only the marker endpoint, including the fallback", () => {
    attachChrome(false);
    attachChrome(true);
    const commands = launch.mock.calls.filter(([, args]) => args.includes("batch"));
    expect(commands).toHaveLength(2);
    const names = new Set<string>();
    for (const [index, [, args, options]] of commands.entries()) {
      names.add(args[1]);
      expect(args).toEqual(["--session", expect.stringMatching(/^clai-[a-f0-9]{12}$/), "--cdp", index ? "45678" : endpoint,
        "--pin-tab", "batch", "--json", "--omit-command", "--bail"]);
      expect(JSON.parse(options.input)).toEqual([
        ["open", "chrome://version/"], ["wait", "--fn", expect.stringContaining("profile_path")],
        ["eval", expect.stringContaining("profile_path")], ["open", "about:blank"],
      ]);
      expect(options.env.NO_PROXY).toContain("127.0.0.1");
    }
    expect(names.size).toBe(2);
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining(endpoint));
  });

  it("does not probe other ports, start or adopt a session when Chrome is not sharing", () => {
    rmSync(join(root, "DevToolsActivePort"));
    expect(() => attachChrome(false)).toThrow("chrome://inspect/#remote-debugging");
    expect(() => attachChrome(true)).toThrow("No Default Chrome debugging endpoint");
    expect(launch.mock.calls.map(([, args]) => args)).toEqual([["--version"], ["--version"]]);
  });

  it.each(["another profile", "changed target", "headless", "denied", "invalid JSON"])("detaches only its own session on %s", reason => {
    launch.mockReturnValueOnce({ status: 0, stdout: "agent-browser 0.45.1" });
    if (reason === "another profile") launch.mockReturnValueOnce(verified(join(home, "other", "Default")));
    if (reason === "changed target") launch.mockReturnValueOnce(verified(join(root, "Default"), "other"));
    if (reason === "headless") launch.mockReturnValueOnce(verified(null));
    if (reason === "denied") launch.mockReturnValueOnce({ status: 1, stdout: "[]" });
    if (reason === "invalid JSON") launch.mockReturnValueOnce({ status: 0, stdout: "not JSON" });
    expect(() => attachChrome(false)).toThrow("No site opened");
    expect(launch).toHaveBeenCalledTimes(3);
    expect(launch.mock.calls[2]![1]).toEqual(["--session", launch.mock.calls[1]![1][1], "close"]);
    expect(console.log).not.toHaveBeenCalled();
  });

  it("checks version and config without echoing values or disabling policies", () => {
    launch.mockReturnValueOnce({ status: 0, stdout: "agent-browser 0.9.0" });
    expect(() => attachChrome(false)).toThrow("0.45.1+");
    vi.stubEnv("AGENT_BROWSER_CDP", "wss://private.example.test/secret");
    expect(() => attachChrome(false)).toThrow(/variables: AGENT_BROWSER_CDP\.$/);
    vi.stubEnv("AGENT_BROWSER_CDP", undefined);
    writeFileSync(join(home, "agent-browser.json"), JSON.stringify({ userAgent: "spoofed" }));
    expect(() => browserDoctor()).toThrow(/: userAgent\.$/);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it.each(["clai browser attach", "clai browser totp clai-123456789abc login.example.test '@e3'"])("confirms %s", command => {
    expect(classifyShellCommand(command).level).toBe("confirm");
  });
});

describe("Chrome hosts and boundaries", () => {
  it("resolves local Chrome data roots, not a browser chosen by a provider or a copied profile", () => {
    expect(chromeRoot("darwin", "/Users/test", {})).toBe("/Users/test/Library/Application Support/Google/Chrome");
    expect(chromeRoot("linux", "/home/test", {})).toBe("/home/test/.config/google-chrome");
    expect(chromeRoot("linux", "/home/test", { XDG_CONFIG_HOME: "/xdg" })).toBe("/xdg/google-chrome");
    expect(chromeRoot("linux", "/home/test", { CHROME_CONFIG_HOME: "/chrome", XDG_CONFIG_HOME: "/xdg" })).toBe("/chrome/google-chrome");
    expect(chromeRoot("win32", "C:\\Users\\test", { LOCALAPPDATA: "D:\\Local" })).toBe("D:\\Local\\Google\\Chrome\\User Data");
  });

  it("diagnoses remote shells, containers and WSL without selecting any other host", () => {
    const hints = hostHints("linux", "6.6-microsoft-standard-WSL2", { SSH_CONNECTION: "remote", container: "docker" });
    expect(hints).toEqual(expect.arrayContaining(["WSL", "SSH", "container", "no desktop display in shell"]));
    expect(hostHints("linux", "6.6", { WAYLAND_DISPLAY: "wayland-0" })).not.toContain("no desktop display in shell");
  });

  it("handles both Chrome websocket path forms and Windows line endings", () => {
    expect(parseEndpoint("5555\r\n/devtools/browser\r\n").url).toBe("ws://127.0.0.1:5555/devtools/browser");
    expect(parseEndpoint(marker).url).toBe(endpoint);
  });

  it.each(["", "9222", "0\n/devtools/browser", "70000\n/devtools/browser", "1234\n//remote", "1234\n/devtools/browser/../x", "1234\n/devtools/browser?token=x"])("rejects %j", text => {
    expect(() => parseEndpoint(text)).toThrow("Invalid Chrome");
  });
});

describe("test-account authenticator", () => {
  it("matches the last six digits of RFC 6238 test vectors", () => {
    expect(currentCode(host, 59000)).toBe("287082");
    expect(currentCode(host, 1111111109000)).toBe("081804");
  });

  it("sends a code only in the pinned batch stdin, never in shell arguments or output", () => {
    active();
    vi.spyOn(Date, "now").mockReturnValue(59000);
    launch.mockReturnValueOnce(response({}, { filled: true }));
    fillAuthenticator(id, host, "@e3");
    const [, args, options] = launch.mock.calls[3]!;
    expect(args).toContain("--omit-command");
    expect(JSON.parse(options.input)).toEqual([["eval", expect.stringContaining(`https://${host}`)], ["fill", "@e3", "287082"]]);
    expect(JSON.stringify(launch.mock.calls.map(([, argv]) => argv))).not.toMatch(/287082|GEZDG/);
    expect(console.log).not.toHaveBeenCalledWith(expect.stringMatching(/287082|GEZDG/));
  });

  it.each([`http://${host}/`, `https://${host}.evil.test/`, `https://${host}@evil.test/`])("does not send to %s", url => {
    active(url);
    expect(() => fillAuthenticator(id, host, "@e3")).toThrow("origin mismatch");
    expect(launch).toHaveBeenCalledTimes(3);
  });

  it("rejects lost bindings, invalid hostnames and malformed seeds", () => {
    active(undefined, "ws://127.0.0.1:9222/devtools/browser/other");
    expect(() => fillAuthenticator(id, host, "@e3")).toThrow("stale session");
    expect(() => currentCode("../test", 59000)).toThrow("hostname");
    writeFileSync(key, "invalid!");
    expect(() => currentCode(host, 59000)).toThrow("Base32");
  });

  it.skipIf(process.platform === "win32")("rejects exposed or linked secrets", () => {
    chmodSync(key, 0o644);
    expect(() => currentCode(host, 59000)).toThrow("owner-only");
    symlinkSync(key, join(home, "agent-totp", "test.example.test"));
    expect(() => currentCode("test.example.test", 59000)).toThrow("regular seed file");
  });
});

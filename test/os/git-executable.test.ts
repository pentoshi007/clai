import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findExecutableSync } from "../../src/os/command.js";
import { gitExecutable, resolveGitExecutable } from "../../src/os/git-executable.js";

const xcodeSelect = vi.hoisted(() => ({ target: undefined as string | undefined }));

vi.mock("node:fs", async (load) => {
  const actual = await load<typeof import("node:fs")>();
  const realpathSync = (path: Parameters<typeof actual.realpathSync>[0]): string => {
    if (path !== "/var/db/xcode_select_link") return actual.realpathSync(path);
    if (xcodeSelect.target) return xcodeSelect.target;
    throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
  };
  return { ...actual, realpathSync };
});

vi.mock("../../src/os/command.js", () => ({ findExecutableSync: vi.fn() }));

const SHIM = "/usr/bin/git";
const CUSTOM = "/Users/dev/Xcode-custom.app/Contents/Developer";
const SELECTED = "/Applications/Xcode-beta.app/Contents/Developer";
const XCODE = "/Applications/Xcode.app/Contents/Developer";
const TOOLS = "/Library/Developer/CommandLineTools";

const gitIn = (dir: string): string => `${dir}/usr/bin/git`;
const installed = (...dirs: string[]) => {
  const files = new Set(dirs.map(gitIn));
  return (file: string): boolean => files.has(file);
};

beforeEach(() => {
  xcodeSelect.target = undefined;
  vi.stubEnv("DEVELOPER_DIR", "");
});

afterEach(() => vi.unstubAllEnvs());

describe("resolveGitExecutable", () => {
  it("counts the macOS shim as missing git when no developer directory holds git", () => {
    expect(resolveGitExecutable("darwin", SHIM, { exists: installed() })).toBeUndefined();
  });

  it("replaces the shim with the git of DEVELOPER_DIR, the xcode-select target, Xcode.app or the Command Line Tools, in that order", () => {
    vi.stubEnv("DEVELOPER_DIR", ` ${CUSTOM} `);
    xcodeSelect.target = SELECTED;
    expect(resolveGitExecutable("darwin", SHIM, { exists: installed(CUSTOM, SELECTED, XCODE, TOOLS) })).toBe(gitIn(CUSTOM));
    expect(resolveGitExecutable("darwin", SHIM, { exists: installed(SELECTED, XCODE, TOOLS) })).toBe(gitIn(SELECTED));
    expect(resolveGitExecutable("darwin", SHIM, { exists: installed(XCODE, TOOLS) })).toBe(gitIn(XCODE));
    expect(resolveGitExecutable("darwin", SHIM, { exists: installed(TOOLS) })).toBe(gitIn(TOOLS));
  });

  it("uses the Command Line Tools when nothing else is configured", () => {
    expect(resolveGitExecutable("darwin", SHIM, { exists: installed(TOOLS) })).toBe("/Library/Developer/CommandLineTools/usr/bin/git");
  });

  it("reads an Xcode app bundle in DEVELOPER_DIR as its Contents/Developer directory", () => {
    vi.stubEnv("DEVELOPER_DIR", "/Applications/Xcode-beta.app");
    expect(resolveGitExecutable("darwin", SHIM, { exists: installed(SELECTED) })).toBe(gitIn(SELECTED));
    expect(resolveGitExecutable("darwin", SHIM, { developerDirs: ["/Applications/Xcode-beta.app/"], exists: installed(SELECTED) })).toBe(gitIn(SELECTED));
  });

  it("makes a git found through a relative PATH entry absolute", () => {
    expect(resolveGitExecutable(process.platform, join("tools", "git"))).toBe(resolve("tools", "git"));
  });

  it("never returns the shim itself and ignores relative developer directories", () => {
    expect(resolveGitExecutable("darwin", SHIM, { developerDirs: ["/", "relative/Developer"], exists: () => true })).toBeUndefined();
  });

  it.each([
    ["darwin", "/opt/homebrew/bin/git"],
    ["darwin", undefined],
    ["linux", "/usr/bin/git"],
    ["linux", undefined],
    ["win32", "C:\\Program Files\\Git\\cmd\\git.EXE"],
    ["win32", undefined],
  ] as const)("passes a %s result of %s through unchanged", (platform, found) => {
    expect(resolveGitExecutable(platform, found, { developerDirs: [XCODE], exists: () => true })).toBe(found);
  });
});

describe("gitExecutable", () => {
  it("looks git up once per process", () => {
    vi.mocked(findExecutableSync).mockReturnValue("/usr/local/bin/git");
    expect(gitExecutable()).toBe("/usr/local/bin/git");
    vi.mocked(findExecutableSync).mockReturnValue(undefined);
    expect(gitExecutable()).toBe("/usr/local/bin/git");
    expect(findExecutableSync).toHaveBeenCalledOnce();
    expect(findExecutableSync).toHaveBeenCalledWith("git");
  });
});

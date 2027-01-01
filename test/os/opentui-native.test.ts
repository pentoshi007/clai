import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openTuiLibraryOutcome, stableOpenTuiLibrary } from "../../src/os/opentui-native.js";

const library = Buffer.from("native library bytes");
const digest = createHash("sha256").update(library).digest("hex");
let work: string;
let embedded: string;
let previousDataDir: string | undefined;

function versionDirectory(name = digest): string {
  return join(work, "data", "native", "opentui", name);
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "clai-opentui-native-"));
  embedded = join(work, "embedded.so");
  writeFileSync(embedded, library);
  previousDataDir = process.env.CLAI_DATA_DIR;
  process.env.CLAI_DATA_DIR = join(work, "data");
});

afterEach(() => {
  if (previousDataDir === undefined) delete process.env.CLAI_DATA_DIR;
  else process.env.CLAI_DATA_DIR = previousDataDir;
  rmSync(work, { recursive: true, force: true });
});

describe("stableOpenTuiLibrary", () => {
  it("copies the embedded library to a content-addressed path outside the temp directory", () => {
    const path = stableOpenTuiLibrary(embedded, "libopentui.so", digest);
    expect(path).toBe(join(versionDirectory(), "libopentui.so"));
    expect(readFileSync(path)).toEqual(library);
    if (process.platform !== "win32") expect(statSync(versionDirectory()).mode & 0o777).toBe(0o700);
  });

  it("reuses a verified copy without reading the embedded file again", () => {
    const first = stableOpenTuiLibrary(embedded, "libopentui.so", digest);
    rmSync(embedded);
    expect(stableOpenTuiLibrary(embedded, "libopentui.so", digest)).toBe(first);
  });

  it("replaces a tampered or truncated copy with the embedded bytes", () => {
    const path = stableOpenTuiLibrary(embedded, "libopentui.so", digest);
    writeFileSync(path, "corrupt");
    expect(stableOpenTuiLibrary(embedded, "libopentui.so", digest)).toBe(path);
    expect(readFileSync(path)).toEqual(library);
  });

  it("removes libraries left by other versions and leaves no staging files", () => {
    const stale = versionDirectory("0".repeat(64));
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, "libopentui.so"), "old");
    const path = stableOpenTuiLibrary(embedded, "libopentui.so", digest);
    expect(existsSync(stale)).toBe(false);
    expect(readFileSync(path)).toEqual(library);
    expect(lstatSync(versionDirectory()).isDirectory()).toBe(true);
  });

  it.skipIf(process.platform === "win32")("refuses a symlinked library directory and falls back to the embedded path", () => {
    const elsewhere = join(work, "elsewhere");
    mkdirSync(elsewhere);
    mkdirSync(join(work, "data"), { recursive: true });
    symlinkSync(elsewhere, join(work, "data", "native"));
    expect(stableOpenTuiLibrary(embedded, "libopentui.so", digest)).toBe(embedded);
    expect(existsSync(join(elsewhere, "opentui"))).toBe(false);
  });

  it("falls back to the embedded path when the data directory cannot hold the library", () => {
    mkdirSync(join(work, "data"), { recursive: true });
    writeFileSync(join(work, "data", "native"), "not a directory");
    expect(stableOpenTuiLibrary(embedded, "libopentui.so", digest)).toBe(embedded);
    expect(openTuiLibraryOutcome()).toEqual({ path: embedded, cacheFailure: expect.stringMatching(/./) });
  });

  it("records the cached path for diagnostics", () => {
    const path = stableOpenTuiLibrary(embedded, "libopentui.so", digest);
    expect(openTuiLibraryOutcome()).toEqual({ path });
  });

  it("never writes bytes that do not match the build digest", () => {
    writeFileSync(embedded, "different bytes");
    expect(stableOpenTuiLibrary(embedded, "libopentui.so", digest)).toBe(embedded);
    expect(existsSync(join(versionDirectory(), "libopentui.so"))).toBe(false);
  });
});

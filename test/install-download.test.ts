import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const payload = Buffer.from("#!/bin/sh\necho 5.0.0\n");
const checksum = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const shell = `
curl() {
  printf '%s\\n' "$2" >> "$FIXTURE/requests"
  cp "$FIXTURE/$(basename "$2")" "$4" 2>/dev/null
}
. ./install/install.sh
`;
const powershell = `
$ErrorActionPreference = 'Stop'
function Invoke-WebRequest {
    param($Uri, $OutFile, [switch]$UseBasicParsing, $Headers)
    Add-Content -LiteralPath "$env:FIXTURE/requests" -Value $Uri -Encoding ASCII
    Copy-Item -LiteralPath (Join-Path $env:FIXTURE ($Uri.Split('/')[-1])) -Destination $OutFile -Force
}
$source = Get-Content -Raw -LiteralPath ./install/install.ps1
$install = $source.Substring(0, $source.IndexOf('# Add to PATH'))
& ([scriptblock]::Create($install))
`;

const windows = process.platform === "win32";
const installers = windows ? ["powershell.exe"] : ["sh"];
if (!windows && process.env.PATH?.split(delimiter).some(dir => existsSync(join(dir, "pwsh")))) installers.push("pwsh");

describe.each(installers)("%s release downloads", (command) => {
  const posix = command === "sh";
  const os = process.platform === "darwin" ? "darwin" : "linux";
  const machine = windows ? execFileSync(command, ["-NoProfile", "-NonInteractive", "-Command",
    "[Environment]::GetEnvironmentVariable('PROCESSOR_ARCHITECTURE','Machine')"], { encoding: "utf8" }).trim() : "";
  const windowsArch = machine === "ARM64" ? "arm64" : "x64";
  const name = posix ? `clai-bun-${os}-${process.arch}` : `clai-bun-windows-${windowsArch}.exe`;
  let root: string;
  let asset: string;
  let dest: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "clai installer "));
    mkdirSync(join(root, "bin"));
    asset = join(root, name);
    dest = join(root, "bin", posix ? "clai" : "clai.exe");
    writeFileSync(asset, payload);
    writeFileSync(asset + ".sha256", checksum(payload));
    writeFileSync(dest, "previous version");
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function archive(bytes: Buffer) {
    writeFileSync(asset + ".gz", bytes);
    writeFileSync(asset + ".gz.sha256", checksum(bytes));
  }

  function install() {
    const args = posix ? ["-c", shell] : ["-NoProfile", "-NonInteractive", "-Command", powershell];
    const run = spawnSync(command, args, {
      encoding: "utf8",
      env: {
        ...process.env, FIXTURE: root, PROCESSOR_ARCHITECTURE: "AMD64", CLAI_BIN_DIR: join(root, "bin"),
        CLAI_SKIP_CHECKSUM: "0", CLAI_DOWNLOAD_BASE: "https://mirror.invalid", CLAI_NO_MIRROR: "0", CLAI_VERSION: "latest",
      },
    });
    if (run.error) throw run.error;
    const requests = readFileSync(join(root, "requests"), "utf8").trim().split(/\r?\n/);
    return { status: run.status, output: run.stdout + run.stderr, requests };
  }

  it("verifies the archive and installs the exact executable without fetching it twice", () => {
    archive(gzipSync(payload));
    const result = install();
    expect(result.status, result.output).toBe(0);
    expect(readFileSync(dest)).toEqual(payload);
    expect(result.requests).toEqual([
      expect.stringMatching(/^https:\/\/github\.com\/.*\.sha256$/),
      expect.stringMatching(/^https:\/\/github\.com\/.*\.gz\.sha256$/),
      `https://mirror.invalid/latest/${name}.gz`,
    ]);
  }, 20_000);

  it.each(["old release", "bad archive hash", "invalid gzip", "wrong executable"])("falls back to a verified binary for %s", reason => {
    if (reason === "bad archive hash") {
      archive(gzipSync(payload));
      writeFileSync(asset + ".gz.sha256", checksum(Buffer.from("different")));
    }
    if (reason === "invalid gzip") archive(Buffer.from("broken"));
    if (reason === "wrong executable") archive(gzipSync(Buffer.from("old version")));
    const result = install();
    expect(result.status, result.output).toBe(0);
    expect(readFileSync(dest)).toEqual(payload);
    expect(result.requests.at(-1)).toBe(`https://mirror.invalid/latest/${name}`);
  }, 20_000);

  it("leaves the prior installation intact when both candidates fail verification", () => {
    archive(gzipSync(Buffer.from("wrong executable")));
    writeFileSync(asset, "bad download");
    const result = install();
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("Checksum mismatch");
    expect(readFileSync(dest, "utf8")).toBe("previous version");
  }, 20_000);
});

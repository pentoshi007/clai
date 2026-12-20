import { createHash, randomUUID } from "node:crypto";
import { accessSync, chmodSync, constants, copyFileSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { canonicalPath } from "./detection.js";
import { downloadBinary } from "./download.js";
import { authorizeUpdate, runElevatedUpdate } from "./elevation.js";
import { currentPlatformTarget, mirrorBaseUrl, REPO, type PerformUpdateOptions, type UpdateInstallResult } from "./installers.js";
import { throwIfCancelled } from "./process.js";
import { verifyExecutable } from "./verification.js";
import { stageWindowsUpdate } from "./windows-stage.js";

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function writableDirectory(path: string, platform = process.platform): boolean {
  try {
    if (platform === "win32") {
      const probe = join(path, `.clai-write-probe-${randomUUID()}`);
      writeFileSync(probe, "", { flag: "wx" });
      rmSync(probe);
    } else accessSync(path, constants.W_OK | constants.X_OK);
    return true;
  } catch { return false; }
}

async function binaryChecksum(urls: readonly string[], options: PerformUpdateOptions): Promise<string> {
  for (const url of urls) {
    try {
      const value = (await downloadBinary(url, 20_000, undefined, options.signal, 4096)).toString("utf8").trim().split(/\s+/)[0];
      if (value && /^[a-f\d]{64}$/i.test(value)) return value.toLowerCase();
    } catch (error) { if (options.signal?.aborted) throw error; }
  }
  throw new Error("could not obtain a valid release checksum; existing installation was kept");
}

async function verifiedDownload(urls: readonly string[], expected: string, options: PerformUpdateOptions): Promise<Buffer> {
  let failure: Error = new Error("update download failed");
  for (const [index, url] of urls.entries()) {
    try {
      const bytes = await downloadBinary(url, 120_000, (progress) => options.onProgress?.({ phase: "downloading", ...progress }), options.signal);
      options.onProgress?.({ phase: "verifying" });
      if (digest(bytes) !== expected) throw new Error("checksum mismatch for update download");
      return bytes;
    } catch (error) {
      throwIfCancelled(options.signal);
      failure = error instanceof Error ? error : new Error(String(error));
      if (index + 1 < urls.length) options.log?.("Mirror unavailable or invalid; trying GitHub releases…");
    }
  }
  throw failure;
}

async function downloadRelease(file: string, options: PerformUpdateOptions) {
  const base = `https://github.com/${options.repo ?? REPO}/releases/download/v${options.version}/${file}`;
  const mirror = `${mirrorBaseUrl()}/v${options.version}/${file}`;
  const useMirror = process.env.CLAI_NO_MIRROR !== "1";
  const sums = useMirror ? [`${base}.sha256`, `${mirror}.sha256`] : [`${base}.sha256`];
  const expected = await binaryChecksum(sums, options);
  options.log?.(`Downloading ${file} (v${options.version})…`);
  const bytes = await verifiedDownload(useMirror ? [mirror, base] : [base], expected, options);
  return { bytes, expected };
}

function replaceDirectly(source: string, destination: string): void {
  const pending = `${destination}.update-${randomUUID()}`;
  copyFileSync(source, pending, constants.COPYFILE_EXCL);
  try {
    chmodSync(pending, 0o755);
    renameSync(pending, destination);
  } finally { rmSync(pending, { force: true }); }
}

const protectedReplacement = `set -eu
exec </dev/null
stage=$(mktemp "$3.update.XXXXXX")
trap 'rm -f "$stage"' EXIT
install -m 755 "$2" "$stage"
if command -v sha256sum >/dev/null 2>&1; then
  actual=$(sha256sum < "$stage")
else
  actual=$(shasum -a 256 < "$stage")
fi
[ "\${actual%% *}" = "$1" ] || { echo 'Staged binary checksum mismatch' >&2; exit 1; }
mv -f "$stage" "$3"`;

async function promote(source: string, destination: string, expected: string, options: PerformUpdateOptions): Promise<void> {
  throwIfCancelled(options.signal);
  try {
    replaceDirectly(source, destination);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code !== "EACCES" && code !== "EPERM") throw error;
    const args = ["-c", protectedReplacement, "clai-update", expected, source, destination];
    await runElevatedUpdate({ file: "sh", args }, destination, options);
  }
  if (digest(readFileSync(destination)) !== expected) throw new Error("installed binary checksum mismatch");
}

function unchanged(destination: string, previousDigest: string): boolean {
  try { return digest(readFileSync(destination)) === previousDigest; } catch { return false; }
}

async function prepareReplacement(options: PerformUpdateOptions) {
  const destination = canonicalPath(options.execPath ?? options.method.executablePath ?? process.execPath);
  if (process.platform === "win32") return { destination };
  const prompt = options.requestSecret && !writableDirectory(dirname(destination));
  if (!options.elevation && !prompt) return { destination };
  return { destination, elevation: await authorizeUpdate(destination, options) };
}

export async function installDirectBinary(options: PerformUpdateOptions): Promise<UpdateInstallResult> {
  throwIfCancelled(options.signal);
  const target = options.target ?? currentPlatformTarget();
  const { destination, elevation } = await prepareReplacement(options);
  const previous = readFileSync(destination);
  const previousDigest = digest(previous);
  const { bytes, expected } = await downloadRelease(target.file, options);
  const stage = mkdtempSync(join(tmpdir(), "clai-update-"));
  let preserve = false;
  try {
    const source = join(stage, target.file);
    const backup = join(stage, "previous-clai");
    writeFileSync(source, bytes, { mode: 0o755 });
    writeFileSync(backup, previous, { mode: 0o755 });
    await verifyExecutable(source, options.version, { signal: options.signal });
    if (!unchanged(destination, previousDigest)) throw new Error("installation changed during update; retry without other update processes");
    throwIfCancelled(options.signal);
    options.onProgress?.({ phase: "installing", detail: destination });
    if (process.platform === "win32") {
      const task = { kind: "binary", source, destination, digest: expected, previousDigest, version: options.version } as const;
      const statusFile = await stageWindowsUpdate(task, options, !writableDirectory(dirname(destination)));
      return { ok: true, method: "binary", outcome: "staged", needsRestart: true, statusFile, message: `verified update staged; close this installation to apply it. Result: ${statusFile}` };
    }
    try {
      await promote(source, destination, expected, { ...options, elevation });
      const installedVersion = await verifyExecutable(destination, options.version);
      return { ok: true, method: "binary", outcome: "applied", installedVersion, needsRestart: true, message: `installed and verified v${installedVersion} → ${destination}` };
    } catch (error) {
      if (unchanged(destination, previousDigest)) throw error;
      try { await promote(backup, destination, previousDigest, { ...options, elevation, signal: undefined }); }
      catch { preserve = true; throw new Error(`update verification and rollback failed for ${destination}; recovery executable retained at ${backup}`); }
      throw new Error(`update verification failed; previous executable restored: ${error instanceof Error ? error.message : String(error)}`);
    }
  } finally { if (!preserve) rmSync(stage, { recursive: true, force: true }); }
}

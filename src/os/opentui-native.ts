import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { getDataDir } from "../store/paths.js";
import { fixOwnerSync } from "./permissions.js";

const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = constants.O_NONBLOCK ?? 0;
const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function privateDirectory(path: string): string {
  mkdirSync(path, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
  if (!lstatSync(path).isDirectory()) throw new Error(`Refusing a non-directory native library path: ${path}`);
  fixOwnerSync(path);
  return path;
}

function versionDirectory(digest: string): string {
  const data = getDataDir();
  mkdirSync(data, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
  fixOwnerSync(data);
  let path = data;
  for (const segment of ["native", "opentui", digest]) path = privateDirectory(join(path, segment));
  return path;
}

function readRegularFile(path: string): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    return fstatSync(fd).isFile() ? readFileSync(fd) : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function holdsDigest(path: string, digest: string): boolean {
  const bytes = readRegularFile(path);
  return bytes !== undefined && sha256(bytes) === digest;
}

function writeAtomically(path: string, bytes: Uint8Array): void {
  const staged = `${path}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(staged, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW, PRIVATE_FILE_MODE);
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    fixOwnerSync(staged);
    renameSync(staged, path);
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(staged, { force: true });
  }
}

function pruneOtherVersions(directory: string): void {
  const current = basename(directory);
  const root = dirname(directory);
  for (const entry of readdirSync(root)) {
    if (entry !== current) rmSync(join(root, entry), { recursive: true, force: true });
  }
}

function materialize(embeddedPath: string, fileName: string, digest: string): string {
  const directory = versionDirectory(digest);
  const library = join(directory, fileName);
  if (holdsDigest(library, digest)) return library;
  const bytes = readFileSync(embeddedPath);
  if (sha256(bytes) !== digest) throw new Error(`Embedded ${fileName} does not match its build digest`);
  writeAtomically(library, bytes);
  pruneOtherVersions(directory);
  return library;
}

export interface OpenTuiLibraryOutcome {
  readonly path: string;
  readonly cacheFailure?: string;
}

let outcome: OpenTuiLibraryOutcome | undefined;

export function openTuiLibraryOutcome(): OpenTuiLibraryOutcome | undefined {
  return outcome;
}

export function stableOpenTuiLibrary(embeddedPath: string, fileName: string, digest: string): string {
  try {
    outcome = { path: materialize(embeddedPath, fileName, digest) };
  } catch (error) {
    outcome = { path: embeddedPath, cacheFailure: error instanceof Error ? error.message : String(error) };
  }
  return outcome.path;
}

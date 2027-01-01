import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = constants.O_NONBLOCK ?? 0;
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Unsafe directory: ${dir}`);
  chmodSync(dir, PRIVATE_DIR_MODE);
}

function syncDirectory(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, constants.O_RDONLY);
    fsyncSync(fd);
  } catch {
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function writeAtomicBytes(path: string, content: string | Buffer): void {
  const dir = dirname(path);
  ensurePrivateDir(dir);
  const temporary = join(dir, `.${randomUUID()}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW, PRIVATE_FILE_MODE);
    if (typeof content === "string") writeFileSync(fd, content, "utf8");
    else writeFileSync(fd, content);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, path);
    syncDirectory(dir);
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(temporary, { force: true });
  }
}

export function writeAtomicText(path: string, content: string): void {
  writeAtomicBytes(path, content);
}

export function writeAtomicJson(path: string, value: unknown): void {
  writeAtomicText(path, JSON.stringify(value));
}

function readWindow(fd: number, maxBytes: number, part: "whole" | "head" | "tail"): string | undefined {
  const stat = fstatSync(fd);
  if (!stat.isFile() || (part === "whole" && stat.size > maxBytes)) return undefined;
  const size = Math.min(stat.size, maxBytes);
  const start = part === "tail" ? stat.size - size : 0;
  const buffer = Buffer.alloc(size);
  let length = 0;
  while (length < size) {
    const count = readSync(fd, buffer, length, size - length, start + length);
    if (!count) break;
    length += count;
  }
  if (part === "whole" && fstatSync(fd).size !== stat.size) return undefined;
  return buffer.subarray(0, length).toString("utf8");
}

export function readSafeFile(path: string, maxBytes: number, part: "whole" | "head" | "tail" = "whole"): string | undefined {
  let fd: number | undefined;
  try {
    if (!O_NOFOLLOW && lstatSync(path).isSymbolicLink()) return undefined;
    fd = openSync(path, constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    return readWindow(fd, maxBytes, part);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function readSafeJson<T>(path: string, maxBytes: number, valid: (value: unknown) => value is T): T | undefined {
  const text = readSafeFile(path, maxBytes);
  if (text === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return valid(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function appendJsonlLine(path: string, entry: unknown, needsLineBreak = false): void {
  ensurePrivateDir(dirname(path));
  if (!O_NOFOLLOW && lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Unsafe append target");
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | O_NOFOLLOW | O_NONBLOCK, PRIVATE_FILE_MODE);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink > 1) throw new Error("Unsafe append target");
    writeFileSync(fd, `${needsLineBreak ? "\n" : ""}${JSON.stringify(entry)}\n`, "utf8");
  } finally {
    closeSync(fd);
  }
}

import { lstatSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

interface Mount {
  readonly point: string;
  readonly caseInsensitive: boolean;
}

const CASE_INSENSITIVE_TYPES = new Set(["vfat", "msdos", "exfat", "ntfs", "ntfs3", "cifs", "smb3", "drvfs"]);
const DRVFS_9P = /(?:^|,)aname=drvfs(?:[;,]|$)/;

let processMounts: readonly Mount[] | undefined;
const darwinDeviceFolding = new Map<number, boolean>();

function flipCase(name: string): string | undefined {
  for (let index = 0; index < name.length; index++) {
    const ch = name[index]!;
    const lower = ch.toLowerCase();
    const upper = ch.toUpperCase();
    if (lower !== upper) return `${name.slice(0, index)}${ch === lower ? upper : lower}${name.slice(index + 1)}`;
  }
  return undefined;
}

export function darwinCaseInsensitive(path: string): boolean {
  let current = path;
  for (;;) {
    const info = lstatSync(current, { throwIfNoEntry: false });
    if (info) {
      const cached = darwinDeviceFolding.get(info.dev);
      if (cached !== undefined) return cached;
      const flipped = flipCase(basename(current));
      if (flipped) {
        const other = lstatSync(join(dirname(current), flipped), { throwIfNoEntry: false });
        const folds = other !== undefined && other.dev === info.dev && other.ino === info.ino;
        darwinDeviceFolding.set(info.dev, folds);
        return folds;
      }
    }
    const parent = dirname(current);
    if (parent === current) return true;
    current = parent;
  }
}

function decodeField(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

function parseMounts(text: string): Mount[] {
  const mounts: Mount[] = [];
  for (const line of text.split("\n")) {
    const [, point, type, options = ""] = line.split(" ");
    if (!point || !type) continue;
    const caseInsensitive = CASE_INSENSITIVE_TYPES.has(type) || (type === "9p" && DRVFS_9P.test(options));
    mounts.push({ point: decodeField(point), caseInsensitive });
  }
  return mounts;
}

function readProcessMounts(): readonly Mount[] {
  if (processMounts) return processMounts;
  try {
    processMounts = parseMounts(readFileSync("/proc/self/mounts", "utf8"));
  } catch {
    processMounts = [];
  }
  return processMounts;
}

function contains(point: string, path: string): boolean {
  return path === point || path.startsWith(point.endsWith("/") ? point : `${point}/`);
}

function mountOf(mounts: readonly Mount[], path: string): Mount | undefined {
  let best: Mount | undefined;
  for (const mount of mounts) {
    if (contains(mount.point, path) && (!best || mount.point.length >= best.point.length)) best = mount;
  }
  return best;
}

export function caseInsensitivePath(path: string, mounts?: string): boolean {
  if (process.platform !== "linux") return false;
  const table = mounts === undefined ? readProcessMounts() : parseMounts(mounts);
  return mountOf(table, path)?.caseInsensitive === true;
}

export function foldPathCase(path: string): string {
  const platform = process.platform;
  const normalized = platform === "darwin" ? path.normalize("NFC") : path;
  const folds = platform === "win32" || (platform === "darwin" ? darwinCaseInsensitive(normalized) : caseInsensitivePath(normalized));
  return folds ? normalized.toLowerCase() : normalized;
}

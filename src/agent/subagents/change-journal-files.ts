import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const FILE_LIMIT = 32 * 1024 * 1024;

export type JournalVia = "fs" | "shell" | "mcp";

export interface JournalState {
  readonly exists: boolean;
  readonly mode?: number | undefined;
  readonly blob?: string | undefined;
  readonly sha256?: string | undefined;
  readonly tooLarge?: boolean | undefined;
}

export interface JournalEntry {
  readonly before: JournalState;
  after?: JournalState | undefined;
  readonly via: JournalVia;
  readonly foreign?: true | undefined;
  additions?: number | undefined;
  deletions?: number | undefined;
}

export interface RevertedCopy extends JournalState {
  readonly left: { readonly exists: boolean; readonly mode?: number | undefined; readonly sha256?: string | undefined };
}

export interface JournalIndex {
  readonly version: 1;
  files: Record<string, JournalEntry>;
  dirs: string[];
  incomplete?: true | undefined;
  unrecorded?: string[] | undefined;
  reverted?: Record<string, RevertedCopy> | undefined;
  pruned?: true | undefined;
}

export interface CurrentFile {
  readonly state: JournalState;
  readonly bytes?: Buffer | undefined;
}

export const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

export const emptyIndex = (): JournalIndex => ({ version: 1, files: {}, dirs: [] });

const missing = (error: unknown): undefined => {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ENOTDIR") return undefined;
  throw error;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function validIndex(value: unknown): value is JournalIndex {
  return isRecord(value) && value.version === 1 && isRecord(value.files) && Array.isArray(value.dirs);
}

export async function currentFile(path: string, limit = FILE_LIMIT): Promise<CurrentFile> {
  const info = await lstat(path).catch(missing);
  if (!info?.isFile()) return { state: { exists: false } };
  const mode = info.mode & 0o7777;
  if (info.size > limit) return { state: { exists: true, mode, tooLarge: true } };
  const bytes = await readFile(path);
  return { state: { exists: true, mode, sha256: sha256(bytes) }, bytes };
}

export const sameContent = (left: JournalState, right: JournalState): boolean =>
  left.exists === right.exists && (!left.exists || (left.sha256 !== undefined && left.sha256 === right.sha256));

export const modeDiffers = (left: JournalState, right: JournalState): boolean =>
  process.platform !== "win32" && left.exists && right.exists
  && left.mode !== undefined && right.mode !== undefined && left.mode !== right.mode;

export const sameState = (left: JournalState, right: JournalState): boolean =>
  sameContent(left, right) && !modeDiffers(left, right);

export class JournalFiles {
  constructor(readonly directory: string) {}

  private get blobs(): string {
    return join(this.directory, "blobs");
  }

  async loadIndex(): Promise<JournalIndex | undefined> {
    const text = await readFile(join(this.directory, "index.json"), "utf8").catch(missing);
    if (text === undefined) return undefined;
    const parsed: unknown = JSON.parse(text);
    if (!validIndex(parsed)) throw new Error("Unreadable change journal index");
    return parsed;
  }

  async saveIndex(index: JournalIndex): Promise<void> {
    await this.writeAtomic(join(this.directory, "index.json"), JSON.stringify(index));
  }

  hasBlob(name: string): Promise<boolean> {
    return stat(join(this.blobs, name)).then(() => true, () => false);
  }

  async putBlob(bytes: Uint8Array): Promise<string> {
    const name = sha256(bytes);
    if (await this.hasBlob(name)) return name;
    await this.writeAtomic(join(this.blobs, name), bytes);
    return name;
  }

  async dropBlob(name: string): Promise<number> {
    const target = join(this.blobs, name);
    const size = await stat(target).then((info) => info.size, () => 0);
    await rm(target, { force: true });
    return size;
  }

  getBlob(name: string): Promise<Buffer> {
    return readFile(join(this.blobs, name));
  }

  async blobBytes(): Promise<number> {
    const names = await readdir(this.blobs).catch(() => [] as string[]);
    const sizes = await Promise.all(names.map((name) => stat(join(this.blobs, name)).then((info) => info.size, () => 0)));
    return sizes.reduce((total, size) => total + size, 0);
  }

  async prune(): Promise<void> {
    await rm(this.blobs, { recursive: true, force: true });
    await this.saveIndex({ ...emptyIndex(), pruned: true });
  }

  private async writeAtomic(target: string, contents: string | Uint8Array): Promise<void> {
    await mkdir(join(target, ".."), { recursive: true, mode: 0o700 });
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, contents, { mode: 0o600 });
      await rename(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

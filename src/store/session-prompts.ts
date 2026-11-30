import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, open, readFile, rename, rm, stat, truncate, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getHistoryDir } from "./paths.js";
import { acquireStorageWriteLock } from "./history/jsonl-lock.js";
import { fixOwner } from "../os/permissions.js";
import { redactSecrets } from "../llm/provider.js";
import { redactUserCredentialsFromMemory } from "../agent/context/user-credentials.js";
import { formatPromptSection } from "./session-prompts-format.js";

const INDEX_BYTES = 16;
const MAX_METADATA_BYTES = 8192;
const JOURNAL_FILES = ["prompts.md", "metadata.jsonl", "offsets.bin"] as const;
const INHERITED_FILE = "inherited";
export const MAX_NAMING_PROMPTS = 16;
export const MAX_NAMING_PROMPT_CHARS = 400;

export interface SessionPromptInput {
  readonly content: string;
  readonly timestamp?: number | undefined;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly imported?: boolean | undefined;
}

export interface SessionPromptEntry extends Omit<SessionPromptInput, "content"> {
  readonly number: number;
  readonly preview: string;
  readonly sectionOffset: number;
  readonly nextOffset: number;
}

export interface NamingPromptWindow {
  readonly count: number;
  readonly prompts: readonly Pick<SessionPromptEntry, "number" | "preview">[];
}

function directory(sessionId: string, historyDir = getHistoryDir()): string {
  return join(historyDir, "prompts", createHash("sha256").update(sessionId).digest("hex"));
}

function excerpt(content: string): string {
  const text = content.replace(/\s+/g, " ").trim();
  if (text.length <= MAX_NAMING_PROMPT_CHARS) return text;
  return `${text.slice(0, 279)}…${text.slice(-120)}`;
}

async function readEntry(index: FileHandle, metadata: FileHandle, number: number): Promise<{
  entry: SessionPromptEntry; metadataEnd: number;
}> {
  const record = Buffer.alloc(INDEX_BYTES);
  const { bytesRead } = await index.read(record, 0, record.length, (number - 1) * INDEX_BYTES);
  if (bytesRead !== INDEX_BYTES) throw new Error("incomplete session prompt index");
  const offset = Number(record.readBigUInt64LE(0));
  const length = Number(record.readBigUInt64LE(8));
  if (!Number.isSafeInteger(offset) || offset < 0 || length < 1 || length > MAX_METADATA_BYTES) {
    throw new Error("invalid session prompt index");
  }
  const data = Buffer.alloc(length);
  const read = await metadata.read(data, 0, length, offset);
  if (read.bytesRead !== length) throw new Error("incomplete session prompt metadata");
  const entry = JSON.parse(data.toString("utf8")) as SessionPromptEntry;
  if (entry.number !== number || typeof entry.preview !== "string" ||
      !Number.isSafeInteger(entry.nextOffset) || entry.nextOffset < 0) {
    throw new Error("invalid session prompt metadata");
  }
  return { entry, metadataEnd: offset + length };
}

async function consistentTail(
  index: FileHandle,
  metadata: FileHandle,
  indexed: number,
  bodySize: number,
): Promise<{ count: number; last: Awaited<ReturnType<typeof readEntry>> | undefined }> {
  for (let number = indexed; number > 0; number -= 1) {
    const last = await readEntry(index, metadata, number).catch(() => undefined);
    if (last && last.entry.nextOffset <= bodySize) return { count: number, last };
  }
  return { count: 0, last: undefined };
}

interface Writer {
  readonly body: FileHandle;
  readonly metadata: FileHandle;
  readonly index: FileHandle;
  count: number;
  bodyEnd: number;
  metadataEnd: number;
}

export class SessionPromptStore {
  readonly path: string;
  private readonly root: string;
  private readonly metadataPath: string;
  private readonly indexPath: string;
  private readonly inheritedPath: string;
  private pending: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private revisionValue = 0;

  constructor(readonly sessionId: string) {
    this.root = directory(sessionId);
    this.path = join(this.root, "prompts.md");
    this.metadataPath = join(this.root, "metadata.jsonl");
    this.indexPath = join(this.root, "offsets.bin");
    this.inheritedPath = join(this.root, INHERITED_FILE);
  }

  get revision(): number {
    return this.revisionValue;
  }

  append(input: SessionPromptInput): Promise<void> {
    if (!input.content.trim()) return Promise.resolve();
    return this.enqueue(() => this.write(async (writer) => {
      await this.appendEntry(writer, input);
    }));
  }

  seed(inputs: Iterable<SessionPromptInput>): Promise<void> {
    return this.enqueue(async () => {
      if (await this.count() > 0) return;
      const iterator = inputs[Symbol.iterator]();
      const first = iterator.next();
      if (first.done) return;
      await this.write(async (writer) => {
        if (writer.count > 0) return;
        await this.appendEntry(writer, first.value);
        for (let next = iterator.next(); !next.done; next = iterator.next()) {
          await this.appendEntry(writer, next.value);
        }
      });
    });
  }

  inheritFrom(source: SessionPromptStore): Promise<void> {
    const pendingSource = source.flush();
    return this.enqueue(async () => {
      await pendingSource;
      const locks = [`${source.root}.lock`, `${this.root}.lock`].sort();
      const releases: (() => Promise<void>)[] = [];
      let staged: string | undefined;
      try {
        for (const path of new Set(locks)) releases.push(await acquireStorageWriteLock(path, "prompt journal"));
        const inherited = await source.count();
        if (inherited === 0) return;
        if (await this.count() > 0) throw new Error("destination prompt journal is not empty");
        await mkdir(dirname(this.root), { recursive: true, mode: 0o700 });
        staged = await mkdtemp(join(dirname(this.root), ".prompts-"));
        for (const file of JOURNAL_FILES) await copyFile(join(source.root, file), join(staged, file));
        await writeFile(join(staged, INHERITED_FILE), `${inherited}\n`, { mode: 0o600 });
        await fixOwner(staged);
        for (const file of [...JOURNAL_FILES, INHERITED_FILE]) await fixOwner(join(staged, file));
        await rename(staged, this.root);
        staged = undefined;
      } finally {
        try {
          if (staged) await rm(staged, { recursive: true, force: true });
        } finally { for (const release of releases.reverse()) await release(); }
      }
      this.revisionValue += 1;
      this.notifyListeners();
    });
  }

  flush(): Promise<void> {
    return this.pending;
  }

  idle(): Promise<void> {
    return this.pending.catch(() => undefined);
  }

  captureCount(): Promise<number> {
    let count = 0;
    // Keep the snapshot behind pending imports and ahead of future submissions.
    return this.enqueue(async () => { count = await this.count(); }).then(() => count);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async count(): Promise<number> {
    try {
      return Math.floor((await stat(this.indexPath)).size / INDEX_BYTES);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
  }

  async namingWindow(): Promise<NamingPromptWindow> {
    await this.idle();
    const total = await this.count();
    const offset = Math.min(total, await this.inheritedCount());
    const count = total - offset;
    if (!count) return { count: 0, prompts: [] };
    const recentStart = Math.max(1, count - 7);
    const positions = new Set<number>();
    for (let sample = 0; sample < 8 && recentStart > 1; sample++) {
      positions.add(1 + Math.round(sample * (recentStart - 2) / 7));
    }
    for (let number = recentStart; number <= count; number++) positions.add(number);
    const index = await open(this.indexPath, "r");
    try {
      const metadata = await open(this.metadataPath, "r");
      try {
        const prompts = await Promise.all([...positions].sort((a, b) => a - b).map(async (number) => {
          const { entry } = await readEntry(index, metadata, offset + number);
          return { number, preview: entry.preview };
        }));
        return { count, prompts };
      } finally { await metadata.close(); }
    } finally { await index.close(); }
  }

  private async inheritedCount(): Promise<number> {
    try {
      const value = Number.parseInt(await readFile(this.inheritedPath, "utf8"), 10);
      return Number.isSafeInteger(value) && value > 0 ? value : 0;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.pending.then(operation, operation);
    this.pending = result;
    void result.catch(() => undefined);
    return result;
  }

  private async write(operation: (writer: Writer) => Promise<void>): Promise<void> {
    const release = await acquireStorageWriteLock(`${this.root}.lock`, "prompt journal");
    const handles: FileHandle[] = [];
    try {
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      await fixOwner(this.root);
      for (const path of [this.path, this.metadataPath, this.indexPath]) {
        handles.push(await open(path, "a+", 0o600));
        await fixOwner(path);
      }
      const [body, metadata, index] = handles as [FileHandle, FileHandle, FileHandle];
      const indexSize = (await index.stat()).size;
      const bodySize = (await body.stat()).size;
      const metadataSize = (await metadata.stat()).size;
      const { count, last } = await consistentTail(index, metadata, Math.floor(indexSize / INDEX_BYTES), bodySize);
      const bodyEnd = last?.entry.nextOffset ?? 0;
      const metadataEnd = last?.metadataEnd ?? 0;
      if (indexSize > count * INDEX_BYTES) await truncate(this.indexPath, count * INDEX_BYTES);
      if (metadataSize > metadataEnd) await truncate(this.metadataPath, metadataEnd);
      if (bodySize > bodyEnd) await truncate(this.path, bodyEnd);
      await operation({ body, metadata, index, count, bodyEnd, metadataEnd });
      await body.sync();
      await metadata.sync();
      await index.sync();
    } finally {
      await Promise.allSettled(handles.map((handle) => handle.close()));
      await release();
    }
    this.notifyListeners();
  }

  private notifyListeners(): void {
    for (const listener of this.listeners) {
      try { listener(); } catch {}
    }
  }

  private async appendEntry(writer: Writer, input: SessionPromptInput): Promise<void> {
    const content = redactUserCredentialsFromMemory(input.content).replace(
      /\b(?:gsk_|rv_|AIza|AQ\.|sk-|nvapi-|wk-|ws-)[A-Za-z0-9._-]+/g,
      (credential) => redactSecrets(credential),
    );
    const number = writer.count + 1;
    const body = formatPromptSection(this.sessionId, number, { ...input, content });
    const entry: SessionPromptEntry = {
      number,
      preview: excerpt(content),
      ...(input.timestamp !== undefined ? { timestamp: input.timestamp } : {}),
      ...(input.provider ? { provider: input.provider.slice(0, 128) } : {}),
      ...(input.model ? { model: input.model.slice(0, 256) } : {}),
      ...(input.effort ? { effort: input.effort.slice(0, 32) } : {}),
      ...(input.imported ? { imported: true } : {}),
      sectionOffset: writer.bodyEnd,
      nextOffset: writer.bodyEnd + Buffer.byteLength(body),
    };
    const data = `${JSON.stringify(entry)}\n`;
    const length = Buffer.byteLength(data);
    if (length > MAX_METADATA_BYTES) throw new Error("session prompt metadata exceeds its limit");
    const index = Buffer.alloc(INDEX_BYTES);
    index.writeBigUInt64LE(BigInt(writer.metadataEnd), 0);
    index.writeBigUInt64LE(BigInt(length), 8);
    await writer.body.writeFile(body);
    await writer.metadata.writeFile(data);
    await writer.index.writeFile(index);
    writer.count = number;
    writer.bodyEnd = entry.nextOffset;
    writer.metadataEnd += length;
  }
}

export async function removeSessionPrompts(sessionId: string): Promise<boolean> {
  const root = directory(sessionId);
  const release = await acquireStorageWriteLock(`${root}.lock`, "prompt journal");
  try {
    const exists = await stat(root).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
    await rm(root, { recursive: true, force: true });
    return exists;
  } finally { await release(); }
}

async function readPrompt(root: string, number: number): Promise<string> {
  const index = await open(join(root, "offsets.bin"), "r");
  try {
    const metadata = await open(join(root, "metadata.jsonl"), "r");
    try {
      const { entry } = await readEntry(index, metadata, number);
      const body = await open(join(root, "prompts.md"), "r");
      try {
        const length = entry.nextOffset - entry.sectionOffset;
        if (!Number.isSafeInteger(entry.sectionOffset) || entry.sectionOffset < 0 ||
            length < 1 || entry.nextOffset > (await body.stat()).size) throw new Error("invalid session prompt body range");
        const buffer = Buffer.alloc(length);
        const read = await body.read(buffer, 0, length, entry.sectionOffset);
        if (read.bytesRead !== length) throw new Error("incomplete session prompt body");
        // The journal quotes each prompt line, including blank lines. Remove
        // only that outer marker so multiline text and user quotes survive.
        return buffer.toString("utf8").split("\n")
          .filter((line) => line.startsWith("> "))
          .map((line) => line.slice(2)).join("\n");
      } finally { await body.close(); }
    } finally { await metadata.close(); }
  } finally { await index.close(); }
}

export interface SavedPromptReader {
  readOlder(): Promise<string | undefined>;
}

export function createSavedPromptReader(current: SessionPromptStore): SavedPromptReader {
  const currentRoot = dirname(current.path);
  const snapshot = current.captureCount();
  void snapshot.catch(() => undefined);
  let remaining: number | undefined;
  return {
    async readOlder() {
      remaining ??= await snapshot;
      while (remaining > 0) {
        try {
          const text = await readPrompt(currentRoot, remaining--);
          if (text.trim()) return text;
        } catch {}
      }
      return undefined;
    },
  };
}

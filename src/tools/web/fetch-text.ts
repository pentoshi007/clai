import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rm, type FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fixOwner } from "../../os/permissions.js";
import { shouldSaveToolOutput } from "../../store/config/settings.js";
import { getArtifactDir } from "../../store/paths.js";
import { MAX_MAX_BYTES } from "./types.js";

export const FETCH_INLINE_BYTES = 96 * 1024;

export interface FetchText {
  body: string;
  overflow?: {
    bytes: number;
    lines: number;
    tail: string;
    path?: string | undefined;
    problem?: string | undefined;
  } | undefined;
}

export function lineBreaks(text: string): number {
  let count = 0;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) count++;
  return count;
}

export async function discardFetchFile(path: string | undefined): Promise<void> {
  if (path) await rm(path, { force: true }).catch(() => undefined);
}

export class FetchSpool {
  private bytes = 0;
  private lines = 1;
  private head = "";
  private tail = "";
  private file: FileHandle | undefined;
  private path: string | undefined;
  private problem: string | undefined;

  constructor(private readonly inlineBytes: number) {}

  private async startFile(): Promise<void> {
    if (!shouldSaveToolOutput(true)) {
      this.problem = "private mode prevents writing fetch files";
      return;
    }
    const dir = resolve(getArtifactDir());
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, `fetch-${randomUUID()}.txt`);
    this.file = await open(path, "wx", 0o600);
    this.path = path;
    await this.file.writeFile(this.head);
  }

  async discard(): Promise<void> {
    await this.file?.close().catch(() => undefined);
    this.file = undefined;
    await discardFetchFile(this.path);
    this.path = undefined;
  }

  private async failed(error: unknown): Promise<void> {
    await this.discard();
    this.problem = `could not save fetch file: ${error instanceof Error ? error.message : String(error)}`;
  }

  async write(text: string): Promise<void> {
    if (!text) return;
    this.bytes += Buffer.byteLength(text);
    this.lines += lineBreaks(text);
    if (this.bytes > MAX_MAX_BYTES) throw new Error(`Rendered text exceeds the ${MAX_MAX_BYTES}-byte safety limit`);
    if (this.bytes <= this.inlineBytes) {
      this.head += text;
      return;
    }
    try {
      if (!this.file && !this.problem) {
        this.tail = this.head;
        await this.startFile();
      }
      await this.file?.writeFile(text);
    } catch (error) {
      await this.failed(error);
    }
    const window = this.inlineBytes + 4;
    if (this.head.length < window) this.head += text.slice(0, window - this.head.length);
    this.tail = (this.tail + text).slice(-window);
  }

  async finish(): Promise<FetchText> {
    if (this.bytes <= this.inlineBytes) return { body: this.head };
    try {
      await this.file?.close();
      if (this.path) await fixOwner(this.path);
    } catch (error) {
      await this.failed(error);
    }
    return {
      body: this.head,
      overflow: { bytes: this.bytes, lines: this.lines, tail: this.tail, path: this.path, problem: this.problem },
    };
  }
}

export async function frameFetchText(
  captured: FetchText, prefix: string, suffix: string, inlineBytes: number, signal?: AbortSignal,
): Promise<FetchText> {
  if (!prefix && !suffix) return captured;
  const { body, overflow } = captured;
  if (overflow && !overflow.path) {
    return {
      body: prefix + body,
      overflow: {
        ...overflow,
        tail: overflow.tail + suffix,
        lines: overflow.lines + lineBreaks(prefix) + lineBreaks(suffix),
        bytes: overflow.bytes + Buffer.byteLength(prefix) + Buffer.byteLength(suffix),
      },
    };
  }
  const spool = new FetchSpool(inlineBytes);
  try {
    await spool.write(prefix);
    if (overflow?.path) {
      const file = createReadStream(overflow.path, { encoding: "utf8", signal });
      for await (const chunk of file) await spool.write(chunk);
    } else {
      await spool.write(body);
    }
    await spool.write(suffix);
    return await spool.finish();
  } catch (error) {
    await spool.discard();
    throw error;
  } finally {
    await discardFetchFile(overflow?.path);
  }
}

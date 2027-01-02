import { randomUUID } from "node:crypto";
import { mkdir, open, type FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fixOwner } from "../../os/permissions.js";
import { shouldSaveToolOutput } from "../../store/config/settings.js";
import { getArtifactDir } from "../../store/paths.js";
import { discardFetchFile } from "./fetch-text.js";

export interface BinaryArtifact {
  readonly path?: string | undefined;
  readonly problem?: string | undefined;
}

export interface BinaryNoticeInput {
  readonly contentType: string;
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly truncated: boolean;
}

const EXTENSIONS: Readonly<Record<string, string>> = {
  "application/pdf": ".pdf",
  "application/zip": ".zip",
  "image/gif": ".gif",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/svg+xml": ".svg",
  "image/webp": ".webp",
};

export function binarySavingProblem(): string | undefined {
  return shouldSaveToolOutput(true) ? undefined : "private mode prevents saving it to a file";
}

function extensionFor(contentType: string): string {
  const base = contentType.toLowerCase().split(";", 1)[0]?.trim() ?? "";
  return EXTENSIONS[base] ?? ".bin";
}

function describe(error: unknown): string {
  return `could not save it: ${error instanceof Error ? error.message : String(error)}`;
}

export function binaryNotice(input: BinaryNoticeInput): string {
  const limited = input.truncated ? ", limited by maxBytes" : "";
  return (
    `Binary content (${input.contentType}) saved to ${input.path} ` +
    `(${input.bytes} bytes${limited}, sha256 ${input.sha256}). ` +
    "It is not shown inline; read the file with a tool for its type, such as pdf.read, image.view or image.ocr, or with shell tools."
  );
}

export class BinarySpool {
  private file: FileHandle | undefined;
  private path: string | undefined;
  private problem: string | undefined = binarySavingProblem();

  constructor(private readonly contentType: string) {}

  get blocked(): boolean {
    return this.problem !== undefined;
  }

  async write(chunk: Buffer): Promise<void> {
    if (this.problem) return;
    try {
      this.file ??= await this.open();
      await this.file.write(chunk);
    } catch (error) {
      await this.discard();
      this.problem = describe(error);
    }
  }

  async finish(): Promise<BinaryArtifact> {
    if (this.problem) return { problem: this.problem };
    try {
      const file = this.file ?? await this.open();
      this.file = undefined;
      await file.close();
      if (this.path) await fixOwner(this.path);
      return { path: this.path };
    } catch (error) {
      await this.discard();
      this.problem = describe(error);
      return { problem: this.problem };
    }
  }

  async discard(): Promise<void> {
    await this.file?.close().catch(() => undefined);
    this.file = undefined;
    await discardFetchFile(this.path);
    this.path = undefined;
  }

  private async open(): Promise<FileHandle> {
    const dir = resolve(getArtifactDir());
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, `fetch-${randomUUID()}${extensionFor(this.contentType)}`);
    const file = await open(path, "wx", 0o600);
    this.path = path;
    return file;
  }
}

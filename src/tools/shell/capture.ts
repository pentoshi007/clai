import { looksInteractiveStdin } from "../shell.js";
import { allowInteractiveStdinInherit } from "./internals.js";
import { StringDecoder } from "node:string_decoder";

export { openArtifact } from "./artifact.js";

export const DEFAULT_MAX_MODEL_BYTES = 12_000;

export const DEFAULT_MAX_CAPTURE_BYTES = 500 * 1024 * 1024;

export function chooseStdio(
  command: string,
  preference: boolean | "auto" | undefined,
): ["ignore" | "inherit", "pipe", "pipe"] {
  if (!allowInteractiveStdinInherit) return ["ignore", "pipe", "pipe"];
  if (preference === false) return ["ignore", "pipe", "pipe"];
  const wantInteractive =
    preference === true ||
    ((preference === "auto" || preference === undefined) &&
      looksInteractiveStdin(command));
  if (!wantInteractive) return ["ignore", "pipe", "pipe"];
  if (process.stdin.isTTY) return ["inherit", "pipe", "pipe"];
  return ["ignore", "pipe", "pipe"];
}

export function takeOverCookedStdin(): () => void {
  if (!process.stdin.isTTY) return () => {};
  const stream = process.stdin as NodeJS.ReadStream & { isRaw?: boolean };
  const wasRaw = Boolean(stream.isRaw);
  try {
    if (wasRaw) stream.setRawMode(false);
    process.stdin.pause();
  } catch {
  }
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    try {
      if (process.stdin.isTTY) {
        if (wasRaw) stream.setRawMode(true);
      }
    } catch {
    }
    try {
      process.stdin.resume();
    } catch {
    }
  };
}

export class OutputDecoder {
  private readonly decoder = new StringDecoder("utf8");
  private sniffed = 0;
  private nonPrintable = 0;
  private binaryDetected = false;

  decode(chunk: Buffer): { text: string; bytes: number } {
    this.sniff(chunk);
    return { text: this.decoder.write(chunk), bytes: chunk.byteLength };
  }

  end(): string {
    return this.decoder.end();
  }

  get isBinary(): boolean {
    return this.binaryDetected;
  }

  private sniff(chunk: Buffer): void {
    if (this.binaryDetected || this.sniffed >= 2_048) return;
    const sample = chunk.subarray(0, 2_048 - this.sniffed);
    for (const byte of sample) {
      if (byte === 0) {
        this.binaryDetected = true;
        return;
      }
      if (byte < 9 || (byte > 13 && byte < 32)) this.nonPrintable += 1;
    }
    this.sniffed += sample.byteLength;
    if (this.sniffed >= 256 && this.nonPrintable / this.sniffed > 0.3) {
      this.binaryDetected = true;
    }
  }
}

export function utf8Prefix(text: string, maxBytes: number): string {
  const buffer = Buffer.alloc(maxBytes);
  const written = buffer.write(text);
  return buffer.toString("utf8", 0, written);
}

export class RingBuffer {
  private readonly buffer: Buffer;
  private next = 0;
  private bytes = 0;

  constructor(private readonly capacity: number) {
    this.buffer = Buffer.alloc(capacity);
  }

  private get start(): number {
    return (this.next + this.capacity - this.bytes) % this.capacity;
  }

  push(text: string): void {
    if (!this.capacity) return;
    const chunk = Buffer.from(text).subarray(-this.capacity);
    const copied = chunk.copy(this.buffer, this.next);
    if (copied < chunk.length) chunk.copy(this.buffer, 0, copied);
    this.next = (this.next + chunk.length) % this.capacity;
    this.bytes = Math.min(this.capacity, this.bytes + chunk.length);
    while (this.bytes && (this.buffer[this.start]! & 0xc0) === 0x80) this.bytes--;
  }

  toString(): string {
    if (!this.bytes) return "";
    const start = this.start;
    if (start < this.next) return this.buffer.toString("utf8", start, this.next);
    return Buffer.concat([this.buffer.subarray(start), this.buffer.subarray(0, this.next)]).toString();
  }

  size(): number {
    return this.bytes;
  }
}

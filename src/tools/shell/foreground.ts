import type { ChildProcess } from "node:child_process";
import type { ToolResult } from "../../types.js";
import { MAX_STREAM_BYTES } from "../jobs/redacted-writer.js";

const PAGE_BYTES = 64 * 1024;

export class ForegroundOutput {
  private readonly pages: Buffer[] = [];
  private bytes = 0;

  append(chunk: Buffer): void {
    let read = 0;
    while (read < chunk.length && this.bytes < MAX_STREAM_BYTES) {
      const offset = this.bytes % PAGE_BYTES;
      if (offset === 0) this.pages.push(Buffer.allocUnsafe(PAGE_BYTES));
      const copied = chunk.copy(this.pages.at(-1)!, offset, read);
      this.bytes += copied;
      read += copied;
    }
    this.bytes += chunk.length - read;
  }

  get droppedBytes(): number {
    return Math.max(0, this.bytes - MAX_STREAM_BYTES);
  }

  *drain(): Generator<Buffer> {
    let remaining = this.bytes;
    for (const page of this.pages) {
      yield page.subarray(0, remaining);
      remaining -= PAGE_BYTES;
    }
    this.pages.length = 0;
  }
}

export type ForegroundStreams = Record<"stdout" | "stderr", ForegroundOutput>;

export type OfferForegroundShell = (
  child: ChildProcess,
  streams: ForegroundStreams,
  transfer: (receipt: ToolResult) => void,
) => {
  withdraw: () => void;
  promoteOnTimeout?: (timeoutMs: number) => ToolResult;
};

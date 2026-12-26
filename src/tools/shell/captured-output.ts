import { redactSecrets } from "../../llm/provider.js";
import type { ToolResult, ToolStats } from "../../types.js";
import type { ShellExecArgs } from "../shell.js";
import type { ShellArtifact } from "./artifact.js";
import { DEFAULT_MAX_CAPTURE_BYTES, DEFAULT_MAX_MODEL_BYTES, OutputDecoder, RingBuffer, utf8Prefix } from "./capture.js";
import { ForegroundOutput, type ForegroundStreams } from "./foreground.js";
import { benignNoMatchTool, binarySuppressionNotice } from "./internals.js";

export type StopReason = "abort" | "timeout" | "cap";

function noMatchNote(tool: string): string {
  if (["diff", "diff3", "cmp", "comm"].includes(tool)) return "files differ";
  if (["test", "["].includes(tool)) return "condition false";
  return "no matching lines";
}

function failedOutput(output: string, reason: StopReason, maxBytes: number) {
  if (reason === "cap") {
    const message = output ? `Command killed after exceeding capture cap of ${maxBytes.toLocaleString()} bytes.` : "Command exceeded capture cap.";
    return { ok: false, exitCode: 137, truncated: true, output: [output, message].filter(Boolean).join("\n") };
  }
  const message = reason === "abort" ? "Command aborted." : "Command timed out.";
  return { ok: false, exitCode: reason === "abort" ? 130 : 124, output: [output, message].filter(Boolean).join("\n") };
}

export class CapturedOutput {
  private readonly decoders = { stdout: new OutputDecoder(), stderr: new OutputDecoder() };
  private readonly modelBytes: number;
  private readonly maxBytes: number;
  private tail?: RingBuffer;
  private head = "";
  private bytesRead = 0;
  private textBytes = 0;
  private linesRead = 0;
  private capped = false;
  readonly streams: ForegroundStreams | undefined;

  constructor(
    private readonly args: ShellExecArgs,
    private readonly artifact: ShellArtifact | undefined,
    private readonly start: number,
    private readonly display?: string,
  ) {
    this.modelBytes = Math.max(0, Math.floor(args.maxModelBytes ?? DEFAULT_MAX_MODEL_BYTES));
    this.maxBytes = args.maxCaptureBytes ?? DEFAULT_MAX_CAPTURE_BYTES;
    if (args.offerForeground) this.streams = { stdout: new ForegroundOutput(), stderr: new ForegroundOutput() };
  }

  append(chunk: Buffer, stream: "stdout" | "stderr"): boolean {
    this.streams?.[stream].append(chunk);
    const { text, bytes } = this.decoders[stream].decode(chunk);
    this.bytesRead += bytes;
    this.recordText(text, stream);
    return this.capped && this.args.onLimit === "terminate";
  }

  private recordText(text: string, stream: "stdout" | "stderr"): void {
    if (!text) return;
    this.linesRead += text.split("\n").length - 1;
    this.textBytes += Buffer.byteLength(text);
    this.writeArtifact(text);
    this.keepPreview(text);
    this.args.onOutput?.(text, stream);
  }

  private keepPreview(text: string): void {
    if (this.tail) return this.tail.push(text);
    if (this.textBytes <= this.modelBytes) {
      this.head += text;
      return;
    }
    const full = this.head + text;
    const half = Math.floor(this.modelBytes / 2);
    this.head = utf8Prefix(full, half);
    this.tail = new RingBuffer(this.modelBytes - half);
    this.tail.push(full.slice(this.head.length));
  }

  private writeArtifact(text: string): void {
    if (!this.artifact || this.capped) return;
    const overflow = this.textBytes - this.maxBytes;
    if (overflow <= 0) return this.artifact.write(text);
    const remaining = Buffer.byteLength(text) - overflow;
    if (remaining > 0) this.artifact.write(utf8Prefix(text, remaining));
    this.capped = true;
    this.artifact.end();
  }

  private preview(dropped: number): string {
    const binary = this.decoders.stdout.isBinary || this.decoders.stderr.isBinary;
    if (this.display === undefined && binary) return binarySuppressionNotice(this.bytesRead, undefined);
    let combined = this.head;
    if (this.tail) {
      const unit = dropped === 1 ? "byte" : "bytes";
      combined += `\n... (${dropped.toLocaleString()} ${unit} omitted from shell preview) ...\n${this.tail.toString()}`;
    }
    const output = this.display === undefined ? combined : `$ ${this.display}\n${combined}`;
    return redactSecrets(output.trimEnd());
  }

  result(code: number | null, stop: StopReason | undefined): ToolResult {
    this.recordText(this.decoders.stdout.end(), "stdout");
    this.recordText(this.decoders.stderr.end(), "stderr");
    const bytesDropped = this.tail ? this.textBytes - Buffer.byteLength(this.head) - this.tail.size() : 0;
    const stats: ToolStats = {
      bytesRead: this.bytesRead, bytesDropped, linesRead: this.linesRead,
      elapsedMs: Date.now() - this.start, captureLimitHit: this.capped,
    };
    const output = this.preview(bytesDropped);
    const reason = stop ?? (this.capped ? "cap" : undefined);
    const details = { stats, truncated: bytesDropped > 0, ...(this.display === undefined ? { runFailure: !!reason } : {}) };
    if (reason) return { ...details, ...failedOutput(output, reason, this.maxBytes) };
    const tool = benignNoMatchTool(this.args.requestedCommand ?? this.args.command, code);
    const note = tool ? `[note: exit=1 from ${tool} (${noMatchNote(tool)}) — not an error]` : "";
    return {
      ...details, ok: code === 0 || tool !== undefined, exitCode: code ?? undefined,
      output: [output, note].filter(Boolean).join("\n"),
    };
  }
}

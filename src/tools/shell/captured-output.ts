import { redactSecrets } from "../../llm/provider.js";
import type { ToolResult, ToolStats } from "../../types.js";
import type { ShellExecArgs } from "../shell.js";
import type { ShellArtifact } from "./artifact.js";
import { DEFAULT_MAX_CAPTURE_BYTES, DEFAULT_MAX_MODEL_BYTES, OutputDecoder, RingBuffer } from "./capture.js";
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
  private readonly decoder = new OutputDecoder();
  private readonly halfModel: number;
  private readonly maxBytes: number;
  private readonly tail: RingBuffer;
  private head = "";
  private bytesRead = 0;
  private linesRead = 0;
  private capped = false;
  readonly streams: ForegroundStreams | undefined;

  constructor(
    private readonly args: ShellExecArgs,
    private readonly artifact: ShellArtifact | undefined,
    private readonly start: number,
    private readonly display?: string,
  ) {
    this.halfModel = Math.max(512, Math.floor((args.maxModelBytes ?? DEFAULT_MAX_MODEL_BYTES) / 2));
    this.maxBytes = args.maxCaptureBytes ?? DEFAULT_MAX_CAPTURE_BYTES;
    this.tail = new RingBuffer(this.halfModel);
    if (args.offerForeground) this.streams = { stdout: new ForegroundOutput(), stderr: new ForegroundOutput() };
  }

  append(chunk: Buffer, stream: "stdout" | "stderr"): boolean {
    this.streams?.[stream].append(chunk);
    const { text, bytes } = this.decoder.decode(chunk);
    this.bytesRead += bytes;
    this.linesRead += text.split("\n").length - 1;
    this.writeArtifact(text);
    const room = this.halfModel - this.head.length;
    if (room) this.head += text.slice(0, room);
    if (text.length > room) this.tail.push(text.slice(room));
    this.args.onOutput?.(text, stream);
    return this.capped && this.args.onLimit === "terminate";
  }

  private writeArtifact(text: string): void {
    if (!this.artifact || this.capped) return;
    const overflow = this.bytesRead - this.maxBytes;
    if (overflow <= 0) return this.artifact.write(text);
    if (overflow < text.length) this.artifact.write(text.slice(0, -overflow));
    this.capped = true;
    this.artifact.end();
  }

  private preview(dropped: number): string {
    if (this.display === undefined && this.decoder.isBinary) return binarySuppressionNotice(this.bytesRead, undefined);
    const tail = this.tail.toString();
    const combined = dropped > 0
      ? `${this.head.trim()}\n... (${dropped.toLocaleString()} bytes / ~${this.linesRead.toLocaleString()} lines truncated) ...\n${tail.trim()}`.trim()
      : (this.head + tail).trimEnd();
    return redactSecrets(this.display === undefined ? combined : `$ ${this.display}\n${combined}`.trimEnd());
  }

  result(code: number | null, stop: StopReason | undefined): ToolResult {
    const bytesDropped = Math.max(0, this.bytesRead - this.head.length - this.tail.size());
    const stats: ToolStats = {
      bytesRead: this.bytesRead, bytesDropped, linesRead: this.linesRead,
      elapsedMs: Date.now() - this.start, captureLimitHit: this.capped,
    };
    const output = this.preview(bytesDropped);
    const reason = stop ?? (this.capped ? "cap" : undefined);
    const details = { stats, truncated: bytesDropped > 0, ...(this.display === undefined ? { runFailure: !!reason } : {}) };
    if (reason) return { ...details, ...failedOutput(output, reason, this.maxBytes) };
    const tool = benignNoMatchTool(this.args.requestedCommand ?? this.args.command, code);
    return {
      ...details, ok: code === 0 || tool !== undefined, exitCode: code ?? undefined,
      output: tool ? `${output ? `${output}\n` : ""}[note: exit=1 from ${tool} (${noMatchNote(tool)}) — not an error]` : output,
    };
  }
}

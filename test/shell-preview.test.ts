import { describe, expect, it, vi } from "vitest";
import { formatToolContext } from "../src/agent/tool-output-formatting.js";
import { frameToolResult } from "../src/agent/turn/tool-execution/result-framing.js";
import { RingBuffer } from "../src/tools/shell/capture.js";
import { CapturedOutput } from "../src/tools/shell/captured-output.js";

const call = { name: "shell.exec", args: { command: "printf" } };

function capture(chunks: Buffer[], maxModelBytes = 12_000) {
  const output = new CapturedOutput({ ...call.args, maxModelBytes }, undefined, Date.now());
  for (const chunk of chunks) output.append(chunk, "stdout");
  return output.result(0, undefined);
}

describe("shell preview byte accounting", () => {
  it("delivers all 13 lines with a single accented character and no false notice", () => {
    const text = "café\n" + "line\n".repeat(12);
    const result = capture([Buffer.from(text)]);
    expect(result.stats).toMatchObject({ bytesRead: 66, linesRead: 13, bytesDropped: 0 });
    expect(result.truncated).toBe(false);
    expect(formatToolContext(call, result)).toBe(text.trimEnd());
  });

  it("keeps pending UTF-8 bytes separate when stdout and stderr interleave", () => {
    const output = new CapturedOutput(call.args, undefined, Date.now());
    const emoji = Buffer.from("😀");
    output.append(emoji.subarray(0, 2), "stdout");
    output.append(Buffer.from("notice\n"), "stderr");
    output.append(emoji.subarray(2), "stdout");
    expect(output.result(0, undefined)).toMatchObject({
      output: "notice\n😀", truncated: false, stats: { bytesRead: 11, bytesDropped: 0 },
    });
  });

  it.each([12_000, 12_001])("preserves a split emoji at the midpoint of a full %i-byte preview", limit => {
    const text = "a".repeat(5999) + "😀" + "b".repeat(limit - 6003);
    const bytes = Buffer.from(text);
    const result = capture([bytes.subarray(0, 6000), bytes.subarray(6000, 6002), bytes.subarray(6002)], limit);
    expect(result.stats).toMatchObject({ bytesRead: limit, bytesDropped: 0 });
    expect(result.truncated).toBe(false);
    expect(result.output).toBe(text);
  });

  it("evicts only the excess byte regardless of chunk boundaries", () => {
    const head = "h".repeat(6000);
    const tail = "t".repeat(5998) + "yz";
    const chunks = [head, "!" + tail.slice(0, -2), "yz"].map(text => Buffer.from(text));
    const result = capture(chunks);
    expect(result.stats?.bytesDropped).toBe(1);
    expect(result.truncated).toBe(true);
    expect(result.output).toBe(`${head}\n... (1 byte omitted from shell preview) ...\n${tail}`);
    expect(result.output).toBe(capture([Buffer.concat(chunks)]).output);
    const context = formatToolContext(call, result);
    expect(context).toContain(result.output);
    expect(context).not.toContain("lines truncated");
    expect(context).toContain("Full body was not persisted");
  });

  it("omits whole code points at both cuts and counts only the missing UTF-8 bytes", () => {
    const head = "a".repeat(5999);
    const middle = "😀\n界\né";
    const tail = "b".repeat(5999);
    const bytes = Buffer.from(head + middle + tail);
    const result = capture([bytes.subarray(0, 6001), bytes.subarray(6001)]);
    expect(result.stats).toMatchObject({ bytesDropped: Buffer.byteLength(middle), linesRead: 2 });
    expect(result.output).toBe(`${head}\n... (11 bytes omitted from shell preview) ...\n${tail}`);
    expect(formatToolContext(call, result)).toContain(result.output);
  });
});

it("RingBuffer retains a Unicode-only tail by byte count across repeated wraps", () => {
  const ring = new RingBuffer(8);
  for (const chunk of ["αβ", "γδ", "界", "🌍"]) ring.push(chunk);
  expect(ring.toString()).toBe("界🌍");
  expect(ring.size()).toBe(Buffer.byteLength("界🌍"));
});

it("never substitutes a snapshot of the preview for a missing full shell artifact", async () => {
  const result = capture([Buffer.from("a".repeat(20_000))]);
  const saveArtifact = vi.fn(async () => "preview.txt");
  const emitToolResult = vi.fn();
  const framed = await frameToolResult({
    step: 1,
    saveArtifact,
    setJobArtifact: vi.fn(),
    formatContext: formatToolContext,
    emitToolResult,
    onToolResult: undefined,
    audit: async () => {},
    recordEngagementOutcome: async () => {},
    recordLedgerCall: vi.fn(),
  }, call, result);
  expect(saveArtifact).not.toHaveBeenCalled();
  expect(framed.artifactPath).toBeUndefined();
  expect(framed.contextOutput).toContain("Full body was not persisted");
  expect(emitToolResult).toHaveBeenCalledWith(framed.result, framed.contextOutput, undefined);
});

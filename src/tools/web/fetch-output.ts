import type { ToolResult } from "../../types.js";
import { selectOutput, type OutputSelection } from "../output-selection.js";
import { discardFetchFile, frameFetchText, lineBreaks, type FetchText } from "./fetch-text.js";

type Overflow = NonNullable<FetchText["overflow"]>;

interface Presentation {
  ok: boolean;
  bytesReceived: number;
  truncated: boolean;
  elapsedMs: number;
  inlineBytes: number;
  signal?: AbortSignal | undefined;
  prefix: string;
}

function selectedLines(head: string, overflow: Overflow, options: OutputSelection): string | undefined {
  if (options.topLines === undefined && options.bottomLines === undefined) return undefined;
  const top = Math.max(0, Math.floor(options.topLines ?? 0));
  const bottom = Math.max(0, Math.floor(options.bottomLines ?? 0));
  const omitted = overflow.lines - top - bottom;
  if (omitted <= 0) return undefined;
  const first = head.split("\n", top + 1);
  const last = bottom ? overflow.tail.split("\n") : [""];
  if (first.length <= top || last.length <= bottom) return undefined;
  return [...first.slice(0, top), `... (${omitted} lines omitted)`, ...last.slice(last.length - bottom)].join("\n");
}

function selectLarge(head: string, overflow: Overflow, options: OutputSelection, limit: number): string | undefined {
  const lines = selectedLines(head, overflow, options);
  if (lines !== undefined) {
    const output = selectOutput(lines, { maxOutputBytes: options.maxOutputBytes });
    return Buffer.byteLength(output) <= limit ? output : undefined;
  }
  const max = options.maxOutputBytes;
  if (max === undefined || max > limit) return undefined;
  const bottomOnly = options.bottomLines !== undefined && !options.topLines && options.bottomLines < overflow.lines;
  if (bottomOnly) return undefined;
  return selectOutput(head, { maxOutputBytes: max });
}

function reference(head: string, overflow: Overflow, options: OutputSelection, info: Presentation): string {
  const size = `${overflow.bytes} UTF-8 bytes, ${overflow.lines} ${overflow.lines === 1 ? "line" : "lines"}`;
  const label = info.truncated ? `Capture limited by maxBytes=${info.bytesReceived}` : "Complete response";
  const notice = overflow.path
    ? `[${label} in file: ${overflow.path} (${size}). Search with fs.read pattern/context or offset/limit; use rg -o for long lines. No refetch needed.]`
    : `[Preview only (${size}): ${overflow.problem}. Use explicit line or byte selectors.]`;
  if (options.topLines !== undefined || options.bottomLines !== undefined) return notice;
  const sample = Math.min(1_600, Math.floor(info.inlineBytes / 12));
  const first = head.slice(0, sample).replace(/[\ud800-\udbff]$/, "");
  const last = overflow.tail.slice(-sample).replace(/^[\udc00-\udfff]/, "");
  return `${notice}\nStart:\n${first}\n…\nEnd:\n${last}`;
}

async function presentLarge(head: string, overflow: Overflow, options: OutputSelection, info: Presentation) {
  const selected = selectLarge(head, overflow, options, info.inlineBytes);
  if (selected !== undefined) {
    await discardFetchFile(overflow.path);
    return { output: selected, truncated: true };
  }
  const notice = reference(head, overflow, options, info);
  return {
    output: selectOutput(notice, { maxOutputBytes: options.maxOutputBytes }),
    outputPath: overflow.path,
    warning: overflow.problem,
    truncated: !overflow.path || info.truncated,
  };
}

function presentInline(body: string, options: OutputSelection) {
  const output = selectOutput(body, options);
  return { output, truncated: output !== body };
}

export async function presentFetch(capture: FetchText, options: OutputSelection, info: Presentation): Promise<ToolResult> {
  const { prefix, inlineBytes, signal } = info;
  const suffix = info.truncated && !prefix ? `\n[Capture limited by maxBytes=${info.bytesReceived} decoded bytes]` : "";
  const { body, overflow } = await frameFetchText(capture, prefix, suffix, inlineBytes, signal);
  if (signal?.aborted) {
    await discardFetchFile(overflow?.path);
    signal.throwIfAborted();
  }
  const view = overflow ? await presentLarge(body, overflow, options, info) : presentInline(body, options);
  const size = overflow?.bytes ?? Buffer.byteLength(body);
  return {
    ok: info.ok,
    exitCode: info.ok ? 0 : 1,
    ...view,
    truncated: info.truncated || view.truncated,
    stats: {
      bytesRead: info.bytesReceived,
      bytesDropped: view.truncated ? Math.max(0, size - Buffer.byteLength(view.output)) : 0,
      linesRead: capture.overflow?.lines ?? lineBreaks(capture.body) + 1,
      elapsedMs: info.elapsedMs,
    },
  };
}

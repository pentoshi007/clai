import type { ToolResult } from "../../types.js";
import { fsRead } from "./read.js";
import { MAX_FS_READ_FILES, type FsReadFileInput } from "./read-input.js";
import { boundFsReadOutput, formatFsReadSection } from "./read-sections.js";
import { readWithStamp, type FileGuard } from "./file-versions.js";
import { resolveReadPath } from "./internals.js";

const BATCH_MAX_BYTES = 256 * 1024;
const READ_CONCURRENCY = 3;

export async function fsReadMany(
  files: readonly FsReadFileInput[],
  options: { confirmed?: boolean | undefined; signal?: AbortSignal | undefined; fileGuard?: FileGuard | undefined } = {},
): Promise<ToolResult> {
  if (files.length < 1 || files.length > MAX_FS_READ_FILES) {
    return { ok: false, exitCode: 1, output: `fs.read accepts 1–${MAX_FS_READ_FILES} files per call.` };
  }
  options.signal?.throwIfAborted();
  const { fileGuard, ...readOptions } = options;
  const results: ToolResult[] = new Array(files.length);
  const maxBytes = Math.floor(BATCH_MAX_BYTES / files.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < files.length) {
      options.signal?.throwIfAborted();
      const index = next++;
      const { path, ...filters } = files[index]!;
      try {
        results[index] = await readWithStamp(fileGuard, resolveReadPath(path), () => fsRead(path, {
          ...filters,
          ...readOptions,
          maxBytes: Math.min(filters.maxBytes ?? maxBytes, maxBytes),
        }));
        options.signal?.throwIfAborted();
      } catch (error) {
        options.signal?.throwIfAborted();
        results[index] = { ok: false, exitCode: 1, output: error instanceof Error ? error.message : String(error) };
      }
    }
  };
  const settled = await Promise.allSettled(Array.from({ length: Math.min(READ_CONCURRENCY, files.length) }, worker));
  const rejected = settled.find((result) => result.status === "rejected");
  if (rejected?.status === "rejected") throw rejected.reason;
  return combineReads(files, results);
}

function combineReads(files: readonly FsReadFileInput[], results: readonly ToolResult[]): ToolResult {
  const ok = results.every(result => result.ok);
  const ordinarySections: { start: number; end: number }[] = [];
  let output = "";
  for (const [index, result] of results.entries()) {
    if (index) output += "\n\n";
    const start = output.length;
    output += formatFsReadSection({
      index: index + 1, total: files.length, path: files[index]!.path,
      ok: result.ok, body: result.output || "(empty file)",
    });
    if (!result.skillDocument) ordinarySections.push({ start, end: output.length });
  }
  const instructions = ordinarySections.length < results.length;
  const bounded = instructions ? output : boundFsReadOutput(output, BATCH_MAX_BYTES);
  const receipt: ToolResult = {
    ok, ...(ok ? {} : { exitCode: 1 }), output: bounded,
    truncated: bounded !== output || results.some(result => result.truncated),
  };
  if (instructions) receipt.skillDocument = ordinarySections.length ? { ordinarySections } : true;
  return receipt;
}

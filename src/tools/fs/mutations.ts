import type { ToolResult } from "../../types.js";
import { buildFileChange, formatUnifiedPreview } from "../file-diff.js";
import type { FileChange } from "../file-diff.js";
import { fileKey, withFileMutation, withFileMutations, writeFileAtomic } from "../fs.js";
import { ensureWriteAllowed } from "./internals.js";
import type { FileWrite } from "../fs.js";
import { guardedMutation, type FileGuard } from "./file-versions.js";
import { createHash } from "node:crypto";
import {
  appendFile,
  mkdir,
  open,
  readFile,
  rm,
  stat,
  unlink,
} from "node:fs/promises";
import { dirname } from "node:path";

const LARGE_MUTATION_BYTES = 8 * 1024 * 1024;

export interface MutationOptions {
  readonly confirmed?: boolean | undefined;
  readonly fileGuard?: FileGuard | undefined;
}

export function describeWrite(
  path: string,
  content: string,
  verb: string,
): string {
  const bytes = Buffer.byteLength(content, "utf8");
  const lines = content.length === 0 ? 0 : content.split(/\r?\n/).length;
  const sha = createHash("sha256")
    .update(content, "utf8")
    .digest("hex")
    .slice(0, 12);
  const lastNonEmpty = content
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0)
    .at(-1);
  const tail = lastNonEmpty
    ? lastNonEmpty.length > 80
      ? `${lastNonEmpty.slice(0, 77)}…`
      : lastNonEmpty
    : "(empty)";
  return (
    `${verb} ${path}\n` +
    `  bytes=${bytes} lines=${lines} sha256_12=${sha}\n` +
    `  ends_with: ${JSON.stringify(tail)}\n` +
    `  Do NOT re-read this file to verify the write unless editing further — trust this receipt.`
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readExisting(resolved: string): Promise<string | undefined> {
  try {
    return await readFile(resolved, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

export async function writeWholeFile(
  resolved: string,
  content: string,
): Promise<{ readonly before: string; readonly existed: boolean }> {
  const before = await readExisting(resolved);
  await mkdir(dirname(resolved), { recursive: true });
  await writeFileAtomic(resolved, content);
  return { before: before ?? "", existed: before !== undefined };
}

const WRITE_MANY_MAX_FILES = 50;

interface WriteTarget {
  readonly path: string;
  readonly resolved: string;
  readonly content: string;
}

interface WriteManyOutcome {
  readonly written: string[];
  readonly failures: string[];
  readonly stale: string[];
  readonly changes: FileChange[];
}

function emptyOutcome(): WriteManyOutcome {
  return { written: [], failures: [], stale: [], changes: [] };
}

function isFileWrite(file: unknown): file is FileWrite {
  return typeof file === "object" && file !== null &&
    "path" in file && typeof file.path === "string" && file.path.length > 0 &&
    "content" in file && typeof file.content === "string";
}

function invalidEntry(file: unknown): string {
  return `invalid entry — each file needs a non-empty string "path" and a string "content": ${JSON.stringify(file)}`;
}

function writeManyCountProblem(files: unknown): ToolResult | undefined {
  if (!Array.isArray(files) || files.length === 0) {
    return {
      ok: false,
      output:
        'fs.writeMany requires a non-empty "files" array of { path, content } objects.',
      exitCode: 1,
    };
  }
  if (files.length > WRITE_MANY_MAX_FILES) {
    return {
      ok: false,
      output: `fs.writeMany accepts at most ${WRITE_MANY_MAX_FILES} files per call (got ${files.length}). Split the scaffold into smaller batches.`,
      exitCode: 1,
    };
  }
  return undefined;
}

function recordWritten(
  outcome: WriteManyOutcome,
  { resolved, content }: WriteTarget,
  mutation: { readonly before: string; readonly existed: boolean },
): void {
  const bytes = Buffer.byteLength(content, "utf8");
  const nLines = content.length === 0 ? 0 : content.split(/\r?\n/).length;
  const sha = createHash("sha256").update(content, "utf8").digest("hex").slice(0, 12);
  outcome.written.push(`${resolved} (bytes=${bytes} lines=${nLines} sha256_12=${sha})`);
  outcome.changes.push(buildFileChange({
    path: resolved,
    before: mutation.before,
    after: content,
    kind: mutation.existed ? "overwrite" : "create",
  }));
}

async function writeManySequential(files: readonly unknown[], confirmed: boolean | undefined): Promise<WriteManyOutcome> {
  const outcome = emptyOutcome();
  for (const file of files) {
    if (!isFileWrite(file)) {
      outcome.failures.push(invalidEntry(file));
      continue;
    }
    try {
      const resolved = ensureWriteAllowed(file.path, confirmed);
      const mutation = await withFileMutation(resolved, () => writeWholeFile(resolved, file.content));
      recordWritten(outcome, { path: file.path, resolved, content: file.content }, mutation);
    } catch (error) {
      outcome.failures.push(`${file.path}: ${errorMessage(error)}`);
    }
  }
  return outcome;
}

function lastTargetPerFile(files: readonly unknown[], confirmed: boolean | undefined, outcome: WriteManyOutcome): WriteTarget[] {
  const targets = new Map<string, WriteTarget>();
  for (const file of files) {
    if (!isFileWrite(file)) {
      outcome.failures.push(invalidEntry(file));
      continue;
    }
    try {
      const resolved = ensureWriteAllowed(file.path, confirmed);
      const key = fileKey(resolved);
      targets.delete(key);
      targets.set(key, { path: file.path, resolved, content: file.content });
    } catch (error) {
      outcome.failures.push(`${file.path}: ${errorMessage(error)}`);
    }
  }
  return [...targets.values()];
}

async function directoryTargets(targets: readonly WriteTarget[]): Promise<string[]> {
  const stats = await Promise.all(targets.map((target) => stat(target.resolved).catch(() => undefined)));
  return targets.filter((_, index) => stats[index]?.isDirectory()).map((target) => `${target.path}: is a directory`);
}

async function writeCheckedTargets(targets: readonly WriteTarget[], guard: FileGuard, outcome: WriteManyOutcome): Promise<void> {
  outcome.failures.push(...await directoryTargets(targets));
  if (outcome.failures.length) return;
  const refusals = await Promise.all(targets.map((target) => guard.beforeWrite(target.resolved, "fs.writeMany")));
  outcome.stale.push(...refusals.filter((refusal): refusal is string => refusal !== undefined));
  if (outcome.stale.length) return;
  for (const target of targets) {
    try {
      const mutation = await writeWholeFile(target.resolved, target.content);
      await guard.afterWrite(target.resolved);
      recordWritten(outcome, target, mutation);
    } catch (error) {
      outcome.failures.push(`${target.path}: ${errorMessage(error)}`);
    }
  }
}

async function writeManyGuarded(files: readonly unknown[], confirmed: boolean | undefined, guard: FileGuard): Promise<WriteManyOutcome> {
  const outcome = emptyOutcome();
  const targets = lastTargetPerFile(files, confirmed, outcome);
  await withFileMutations(targets.map((target) => target.resolved), () => writeCheckedTargets(targets, guard, outcome));
  return outcome;
}

function writeManyResult({ written, failures, stale, changes }: WriteManyOutcome): ToolResult {
  const lines: string[] = [];
  if (stale.length > 0) {
    lines.push(`No files were written because ${stale.length} file(s) changed after your last read:`);
    for (const refusal of stale) lines.push(`  ${refusal}`);
  }
  if (written.length > 0) {
    lines.push(`Wrote ${written.length} file(s):`);
    for (const p of written) lines.push(`  ${p}`);
  }
  if (failures.length > 0) {
    lines.push(`Failed ${failures.length} file(s):`);
    for (const f of failures) lines.push(`  ${f}`);
  }
  const ok = failures.length === 0 && stale.length === 0;
  return {
    ok,
    output: lines.join("\n"),
    exitCode: ok ? 0 : 1,
    ...(changes.length > 0 ? { fileChanges: changes } : {}),
  };
}

export async function fsWriteMany(
  files: FileWrite[],
  options: MutationOptions = {},
): Promise<ToolResult> {
  const problem = writeManyCountProblem(files);
  if (problem) return problem;
  const outcome = options.fileGuard
    ? await writeManyGuarded(files, options.confirmed, options.fileGuard)
    : await writeManySequential(files, options.confirmed);
  return writeManyResult(outcome);
}

interface EditTarget {
  readonly oldText: string;
  readonly newText: string;
  readonly count: number;
}

function countOccurrences(content: string, text: string): number {
  let count = 0;
  for (let index = content.indexOf(text); index !== -1; index = content.indexOf(text, index + text.length)) count += 1;
  return count;
}

function editTarget(content: string, oldText: string, newText: string): EditTarget {
  const exact = countOccurrences(content, oldText);
  if (exact > 0) return { oldText, newText, count: exact };
  const hasCRLF = content.includes("\r\n");
  const candidateOld = hasCRLF ? oldText.replace(/\r?\n/g, "\r\n") : oldText.replace(/\r\n/g, "\n");
  const candidateNew = hasCRLF ? newText.replace(/\r?\n/g, "\r\n") : newText.replace(/\r\n/g, "\n");
  const normalized = countOccurrences(content, candidateOld);
  if (normalized > 0) return { oldText: candidateOld, newText: candidateNew, count: normalized };
  const trimmedOld = candidateOld.trimEnd();
  const trimmed = trimmedOld.length > 0 ? countOccurrences(content, trimmedOld) : 0;
  if (trimmed > 0) return { oldText: trimmedOld, newText: candidateNew.trimEnd(), count: trimmed };
  return { oldText, newText, count: 0 };
}

async function editPrecondition(resolved: string, oldText: string): Promise<ToolResult | undefined> {
  const priorStat = await stat(resolved).catch(() => undefined);
  if (priorStat?.isFile() && priorStat.size > LARGE_MUTATION_BYTES) {
    return {
      ok: false,
      output:
        `fs.edit refuses ${resolved}: ${priorStat.size.toLocaleString()} bytes exceeds the ${Math.round(LARGE_MUTATION_BYTES / (1024 * 1024))}MB whole-file edit limit. ` +
        `Use fs.replaceLines for a bounded line range, or a streaming tool (sed -i / awk) via shell.exec.`,
      exitCode: 1,
    };
  }
  if (oldText.length === 0) {
    return {
      ok: false,
      output:
        'fs.edit requires a non-empty oldText copied exactly from current file evidence. Use fs.read first. Use fs.write to create a file, fs.append for start/end insertion, or replace an existing anchor to insert within a file. To delete matched text, keep oldText non-empty and set newText to "".',
      exitCode: 1,
    };
  }
  return undefined;
}

async function noMatchResult(resolved: string, guard: FileGuard | undefined): Promise<ToolResult> {
  const text = `No matches found for the search text in ${resolved}. The text to replace was not found. Re-read or search the current file and copy oldText exactly before retrying; do not repeat the same oldText.`;
  const hint = await guard?.editHint(resolved);
  return { ok: false, output: hint ? `${text} ${hint}` : text, exitCode: 1 };
}

async function editFile(
  resolved: string,
  oldText: string,
  newText: string,
  expected: number,
  guard: FileGuard | undefined,
): Promise<ToolResult> {
  const refusal = await editPrecondition(resolved, oldText);
  if (refusal) return refusal;
  const content = await readFile(resolved, "utf8");
  const target = editTarget(content, oldText, newText);
  if (target.count === 0) return noMatchResult(resolved, guard);
  if (target.count !== expected) {
    return {
      ok: false,
      output: `Found ${target.count} occurrence(s) of the search text, but expected exactly ${expected}. Aborting to avoid unintended changes. Use expectedReplacements=${target.count} if you want to replace all.`,
      exitCode: 1,
    };
  }
  const updated = content.replaceAll(target.oldText, () => target.newText);
  await writeFileAtomic(resolved, updated);
  const change = buildFileChange({
    path: resolved,
    before: content,
    after: updated,
    kind: "edit",
  });
  const preview = formatUnifiedPreview(change, { maxLines: 24 });
  return {
    ok: true,
    output: `Replaced ${target.count} occurrence(s) in ${resolved}.\n${preview}`,
    fileChanges: [change],
  };
}

export async function fsEdit(
  path: string,
  oldText: string,
  newText: string,
  expectedReplacements?: number | undefined,
  options: MutationOptions = {},
): Promise<ToolResult> {
  const resolved = ensureWriteAllowed(path, options.confirmed);
  const { fileGuard } = options;
  return withFileMutation(resolved, () => guardedMutation(fileGuard, resolved, "fs.edit",
    () => editFile(resolved, oldText, newText, expectedReplacements ?? 1, fileGuard)));
}

async function diffableContent(resolved: string): Promise<string> {
  try {
    const st = await stat(resolved);
    return st.isFile() && st.size <= 200_000 ? await readFile(resolved, "utf8") : "";
  } catch {
    return "";
  }
}

async function deletePath(resolved: string, recursive: boolean | undefined): Promise<ToolResult> {
  try {
    if (recursive) {
      await rm(resolved, { recursive: true, force: false });
      return { ok: true, output: `Deleted (recursive): ${resolved}` };
    }
    const before = await diffableContent(resolved);
    await unlink(resolved);
    const change = buildFileChange({ path: resolved, before, after: "", kind: "delete" });
    return { ok: true, output: `Deleted: ${resolved}`, fileChanges: [change] };
  } catch (error) {
    return { ok: false, output: `Delete failed: ${errorMessage(error)}`, exitCode: 1 };
  }
}

export async function fsDelete(
  path: string,
  recursive?: boolean | undefined,
  options: MutationOptions = {},
): Promise<ToolResult> {
  const resolved = ensureWriteAllowed(path, options.confirmed);
  return withFileMutation(resolved, () => guardedMutation(options.fileGuard, resolved, "fs.delete", () => deletePath(resolved, recursive)));
}

function appendShrankFailure(
  path: string,
  expected: number,
  actual: number,
): ToolResult {
  return {
    ok: false,
    output:
      `fs.append integrity check failed: expected prior bytes=${expected} but the file is only ${actual}. ` +
      `It was truncated or this is the wrong path — appending would silently drop the missing content. (${path})`,
    exitCode: 1,
  };
}

function appendAlreadyApplied(
  original: string,
  content: string,
  position: "start" | "end",
): boolean {
  if (content.length === 0) return false;
  return position === "start"
    ? original.startsWith(content)
    : original.endsWith(content);
}

async function fileTailEquals(
  path: string,
  size: number,
  content: string,
): Promise<boolean> {
  const expected = Buffer.from(content, "utf8");
  if (expected.length === 0 || size < expected.length) return false;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, "r");
    const buffer = Buffer.alloc(expected.length);
    await handle.read(buffer, 0, expected.length, size - expected.length);
    return buffer.equals(expected);
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

type AppendPosition = "start" | "end";

function appendOptionProblem(position: string, expectedPriorBytes: number | undefined): ToolResult | undefined {
  if (position !== "start" && position !== "end") {
    return {
      ok: false,
      output: `Invalid position: "${position}". Must be "start" or "end".`,
      exitCode: 1,
    };
  }
  if (
    expectedPriorBytes !== undefined &&
    (!Number.isSafeInteger(expectedPriorBytes) || expectedPriorBytes < 0)
  ) {
    return {
      ok: false,
      output: "fs.append expectedPriorBytes must be a non-negative safe integer.",
      exitCode: 1,
    };
  }
  return undefined;
}

async function appendLargeFile(
  resolved: string,
  content: string,
  priorBytes: number,
  expectedPriorBytes: number | undefined,
): Promise<ToolResult> {
  if (expectedPriorBytes !== undefined && expectedPriorBytes > priorBytes) {
    return appendShrankFailure(resolved, expectedPriorBytes, priorBytes);
  }
  const stale =
    expectedPriorBytes !== undefined && expectedPriorBytes < priorBytes;
  if (stale && (await fileTailEquals(resolved, priorBytes, content))) {
    return {
      ok: true,
      output:
        describeWrite(resolved, content, "Append already applied to") +
        `\n  prior_bytes=${priorBytes} expected_prior_bytes=${expectedPriorBytes}`,
    };
  }
  await appendFile(resolved, content, "utf8");
  const afterBytes =
    (await stat(resolved).catch(() => undefined))?.size ??
    priorBytes + Buffer.byteLength(content, "utf8");
  return {
    ok: true,
    output:
      describeWrite(resolved, content, "Appended (end) to") +
      `\n  prior_bytes=${priorBytes} after_bytes=${afterBytes}` +
      (stale ? `\n  note: expectedPriorBytes=${expectedPriorBytes} was stale; appended at ${priorBytes}.` : "") +
      `\n  note: file exceeds ${Math.round(LARGE_MUTATION_BYTES / (1024 * 1024))}MB — appended in place and skipped the diff/receipt hash of the whole file.`,
  };
}

async function appendCreate(
  resolved: string,
  content: string,
  expectedPriorBytes: number | undefined,
): Promise<ToolResult> {
  if (expectedPriorBytes !== undefined && expectedPriorBytes !== 0) {
    return {
      ok: false,
      output:
        `fs.append integrity check failed: expected prior bytes=${expectedPriorBytes} but file does not exist.`,
      exitCode: 1,
    };
  }
  await mkdir(dirname(resolved), { recursive: true });
  await writeFileAtomic(resolved, content);
  const change = buildFileChange({
    path: resolved,
    before: "",
    after: content,
    kind: "create",
  });
  return {
    ok: true,
    output: describeWrite(resolved, content, "Created"),
    fileChanges: [change],
  };
}

async function appendExisting(
  resolved: string,
  content: string,
  original: string,
  position: AppendPosition,
  expectedPriorBytes: number | undefined,
): Promise<ToolResult> {
  const priorBytes = Buffer.byteLength(original, "utf8");
  if (expectedPriorBytes !== undefined && expectedPriorBytes > priorBytes) {
    return appendShrankFailure(resolved, expectedPriorBytes, priorBytes);
  }
  const stale =
    expectedPriorBytes !== undefined && expectedPriorBytes < priorBytes;
  if (stale && appendAlreadyApplied(original, content, position)) {
    return {
      ok: true,
      output:
        describeWrite(resolved, original, "Append already applied to") +
        `\n  prior_bytes=${priorBytes} expected_prior_bytes=${expectedPriorBytes}`,
    };
  }
  const next = position === "start" ? content + original : original + content;
  await writeFileAtomic(resolved, next);
  const afterBytes = Buffer.byteLength(next, "utf8");
  const change = buildFileChange({
    path: resolved,
    before: original,
    after: next,
    kind: "append",
  });
  return {
    ok: true,
    output:
      describeWrite(resolved, next, `Appended (${position}) to`) +
      `\n  prior_bytes=${priorBytes} after_bytes=${afterBytes}` +
      (stale
        ? `\n  note: expectedPriorBytes=${expectedPriorBytes} was stale; appended at ${priorBytes}.`
        : ""),
    fileChanges: [change],
  };
}

async function appendToFile(
  resolved: string,
  content: string,
  position: AppendPosition,
  expectedPriorBytes: number | undefined,
): Promise<ToolResult> {
  const priorStat = await stat(resolved).catch(() => undefined);
  if (priorStat?.isFile() && priorStat.size > LARGE_MUTATION_BYTES && position === "end") {
    return appendLargeFile(resolved, content, priorStat.size, expectedPriorBytes);
  }
  const original = await readExisting(resolved);
  if (original === undefined) return appendCreate(resolved, content, expectedPriorBytes);
  return appendExisting(resolved, content, original, position, expectedPriorBytes);
}

export async function fsAppend(
  path: string,
  content: string,
  options: MutationOptions & {
    position?: AppendPosition | undefined;
    expectedPriorBytes?: number | undefined;
  } = {},
): Promise<ToolResult> {
  const resolved = ensureWriteAllowed(path, options.confirmed);
  const position = options.position ?? "end";
  const { expectedPriorBytes } = options;
  const problem = appendOptionProblem(position, expectedPriorBytes);
  if (problem) return problem;
  return withFileMutation(resolved, () => guardedMutation(options.fileGuard, resolved, "fs.append",
    () => appendToFile(resolved, content, position, expectedPriorBytes)));
}

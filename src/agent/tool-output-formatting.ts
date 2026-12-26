
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sanitizeDisplayText } from "../ui-core/rendering/sanitize-display.js";
import { fixOwner } from "../os/permissions.js";
import { getArtifactDir } from "../store/paths.js";
import { shouldSaveToolOutput } from "../store/config/settings.js";
import {
  hasStructuredReducer,
  reduceToolOutput,
} from "../tools/policies/output-policy.js";
import type { ChatMessage, ToolCall, ToolResult } from "../types.js";
import { FETCH_INLINE_BYTES } from "../tools/web/fetch-text.js";
import { getReliabilityPolicy } from "./reliability-policy.js";
import { boundFsReadOutput, isFsReadMultiOutput, parseFsReadSections, skillReadOutput } from "../tools/fs/read-sections.js";

function safeArtifactName(name: string): string {
  return (
    name.replace(/[^a-z0-9_.-]+/gi, "-").replace(/^-+|-+$/g, "") ||
    "tool-output"
  );
}

export async function saveToolOutput(
  call: ToolCall,
  output: string,
): Promise<string | undefined> {
  if (!output.trim() || !shouldSaveToolOutput()) return undefined;
  const dir = getArtifactDir();
  try {
    await mkdir(dir, { recursive: true });
    await fixOwner(dir);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const path = join(dir, `${stamp}-${randomUUID().slice(0, 8)}-${safeArtifactName(call.name)}.txt`);
    await writeFile(path, `${output}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
    await fixOwner(path);
    return path;
  } catch {
    return undefined;
  }
}

const ERROR_LINE_RE =
  /\b(?:error|exception|failed|failure|fatal|traceback|panic|ECONNREFUSED|ENOENT|TypeError|SyntaxError|ReferenceError|Cannot find|not found|exit code)\b/i;

const MIN_PARTIAL_LINE_CHARS = 200;
const SUMMARY_OVERHEAD_CHARS = 200;

function lineOmissionNotice(omittedChars: number): string {
  return `… (${omittedChars.toLocaleString()} chars of this line omitted)`;
}

function partialLineKeepChars(line: string, budget: number): number {
  const keep = budget - lineOmissionNotice(line.length).length - 1;
  return keep >= MIN_PARTIAL_LINE_CHARS ? keep : 0;
}

function headPartialLine(line: string, budget: number): string | undefined {
  const keep = partialLineKeepChars(line, budget);
  if (keep === 0) return undefined;
  return `${line.slice(0, keep)}${lineOmissionNotice(line.length - keep)}`;
}

function tailPartialLine(line: string, budget: number): string | undefined {
  const keep = partialLineKeepChars(line, budget);
  if (keep === 0) return undefined;
  return `${lineOmissionNotice(line.length - keep)}${line.slice(line.length - keep)}`;
}

function collectHead(
  lines: readonly string[],
  budget: number,
): { kept: string[]; used: number } {
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const cost = line.length + 1;
    if (used + cost > budget) {
      const partial = headPartialLine(line, budget - used);
      if (partial) {
        kept.push(partial);
        used += partial.length + 1;
      }
      break;
    }
    kept.push(line);
    used += cost;
  }
  return { kept, used };
}

function collectTail(
  lines: readonly string[],
  budget: number,
): { kept: string[]; used: number } {
  const kept: string[] = [];
  let used = 0;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    const cost = line.length + 1;
    if (used + cost > budget) {
      const partial = tailPartialLine(line, budget - used);
      if (partial) {
        kept.unshift(partial);
        used += partial.length + 1;
      }
      break;
    }
    kept.unshift(line);
    used += cost;
  }
  return { kept, used };
}

export function summarizeOutput(
  output: string,
  maxChars = 8_000,
  opts?: { preferErrors?: boolean },
): { text: string; truncated: boolean } {
  if (output.length <= maxChars) return { text: output, truncated: false };

  const lines = output.split(/\r?\n/);

  if (opts?.preferErrors) {
    const errorLines = lines.filter((l) => ERROR_LINE_RE.test(l));
    const tailBudget = Math.floor(maxChars * 0.55);
    const errBudget = maxChars - tailBudget - 80;
    const errBlock = collectHead(errorLines.slice(-80), errBudget).kept;
    const tail = collectTail(lines, tailBudget).kept;
    const body = [
      ...(errBlock.length
        ? ["[error-relevant lines]", ...errBlock, ""]
        : []),
      `... (${lines.length.toLocaleString()} lines truncated; tail kept) ...`,
      ...tail,
    ].join("\n");
    return { text: body.slice(0, maxChars + SUMMARY_OVERHEAD_CHARS), truncated: true };
  }

  const half = Math.floor(maxChars / 2);
  const head = collectHead(lines, half).kept;
  const tail = collectTail(lines, half).kept;

  return {
    text: [
      ...head,
      `... (${lines.length.toLocaleString()} output lines truncated) ...`,
      ...tail,
    ].join("\n"),
    truncated: true,
  };
}

function errorMessage(line: string): string | undefined {
  if (!line.startsWith('{"error":') || line.length > 32_768) return undefined;
  try {
    const result: unknown = JSON.parse(line);
    if (!result || typeof result !== "object" || !("error" in result)) return undefined;
    const { error } = result;
    if (!error || typeof error !== "object" || !("message" in error) || typeof error.message !== "string") return undefined;
    return sanitizeDisplayText(error.message).replace(/\s+/g, " ").trim().slice(0, 120) || undefined;
  } catch {
    return undefined;
  }
}

function failureSnippetFromOutput(output: string | undefined): string {
  const lines = (output ?? "")
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  if (lines.length === 0) return "";
  if (lines.length === 1) {
    const message = errorMessage(lines[0]!);
    if (message) return message;
  }

  const errorLike =
    /command not found|not found|No such file|permission denied|EACCES|ENOENT|error:|fatal:|Traceback|Exception|FAILED|exit code|cannot|can't |couldn't |denied|refused|timed out|timeout|killed|segmentation fault|usage:/i;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (errorLike.test(line)) return line.slice(0, 120);
  }
  return lines[lines.length - 1]!.slice(0, 120);
}

export function failureSummaryLine(result: {
  ok: boolean;
  exitCode?: number | undefined;
  output?: string | undefined;
}, toolName?: string): string | undefined {
  if (result.ok) return undefined;
  const exit =
    typeof result.exitCode === "number" ? `exit=${result.exitCode}` : "failed";
  const hint =
    result.exitCode === 127
      ? "command not found"
      : result.exitCode === 126
        ? "not executable"
        : undefined;
  const sections = toolName === "fs.read" ? parseFsReadSections(result.output ?? "") : [];
  const snippet = sections.length > 0
    ? sections.filter((section) => !section.ok).map((section) =>
      `file ${section.index}/${section.total}: ${failureSnippetFromOutput(section.body)}`,
    ).join("; ")
    : failureSnippetFromOutput(result.output);
  const parts = [exit, hint, snippet && snippet !== hint ? snippet : undefined].filter(
    Boolean,
  );
  return `FAILURE SUMMARY: ${parts.join("; ")}`;
}

export const PASSTHROUGH_CAP_CHARS_LEGACY = 400_000;

export function fsPassthroughCapChars(): number {
  return getReliabilityPolicy().fsPassthroughCapChars;
}

const WEB_SEARCH_CAP_CHARS = 24_000;
const DEFAULT_CONTEXT_CAP_CHARS = 12_000;

function artifactFooter(
  path: string | undefined,
  truncated: boolean,
  cap: number,
  kind: string,
): string {
  if (!truncated) {
    return path ? `\nFull output saved to: ${path}` : "";
  }
  if (path) {
    return (
      `\n\n[${kind} exceeds ${cap.toLocaleString()} chars; head/tail shown. ` +
      `Full artifact: ${path}. ` +
      `Use shell.tail / fs.read on the path if you need more — do not re-run the same tool solely because this view is capped.]`
    );
  }
  return `\n\n[${kind} exceeds ${cap.toLocaleString()} chars; head/tail shown. Full body was not persisted.]`;
}

function shellPreviewFooter(result: ToolResult): string {
  if (!result.outputPath) return "\n\n[Full body was not persisted.]";
  if (result.stats?.captureLimitHit) return `\n\n[Capture limit reached. Partial artifact: ${result.outputPath}]`;
  return `\n\n[Full artifact: ${result.outputPath}. Use fs.read on this path for the omitted output.]`;
}

function fileContext(call: ToolCall, result: ToolResult, output: string): string {
  const cap = fsPassthroughCapChars();
  if (call.name === "fs.read" && isFsReadMultiOutput(output)) {
    const body = boundFsReadOutput(output, cap);
    const footer = body !== output && result.outputPath
      ? `\n\n[Full multi-file output: ${result.outputPath}. Each file above is an independent read; clipped sections have incomplete coverage.]`
      : "";
    return body + footer;
  }
  const { text, truncated } = summarizeOutput(output, cap, { preferErrors: !result.ok });
  if (!truncated) return text;
  const footer = result.outputPath
    ? `\n\n[File content exceeds ${cap.toLocaleString()} chars; head/tail shown. Full artifact: ${result.outputPath}. Continue with fs.read offset/limit or pattern — do not re-issue path-only hoping for more.]`
    : `\n\n[File content exceeds ${cap.toLocaleString()} chars; only head and tail shown. Re-read with offset/limit or pattern for the rest.]`;
  return text + footer;
}

export function fetchesPage(call: ToolCall): boolean {
  return call.name === "web.fetch" || call.name === "http.fetch" || (call.name === "web.search" && Number(call.args.fetchTop) > 0);
}

function pendingFetchCount(messages: readonly ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== "assistant") continue;
    const pending = message.toolCalls?.filter(fetchesPage);
    return pending?.length || 1;
  }
  return 1;
}

export function fetchInlineBudget(windowTokens: number, usedTokens: number, messages: readonly ChatMessage[]): number {
  const available = windowTokens - usedTokens - Math.min(8192, Math.floor(windowTokens / 5));
  const share = Math.floor(available / pendingFetchCount(messages));
  return Math.max(4096, Math.min(FETCH_INLINE_BYTES, share));
}

function fetchContext(result: ToolResult): string {
  const path = result.outputPath;
  if (!path || result.output.includes(path)) return result.output;
  const kind = result.truncated ? "Selected" : "Full";
  return `${result.output}\n${kind} output saved to: ${path}`;
}

export function formatToolContext(call: ToolCall, result: ToolResult): string {
  if (call.name === "skill.load") return result.output;
  if (result.skillDocument) return skillReadOutput(result, fsPassthroughCapChars());
  const output = result.output.trim();
  const failLine = failureSummaryLine(result, call.name);
  if (!output) {
    if (failLine) return failLine;
    return result.ok ? "(no output — command succeeded with an empty body)" : "(no output — command failed with an empty body)";
  }
  if (fetchesPage(call)) {
    return [failLine, fetchContext(result)].filter(Boolean).join("\n");
  }
  return [failLine, boundedContext(call, result, output)].filter(Boolean).join("\n").trim();
}

function boundedContext(call: ToolCall, result: ToolResult, output: string): string {
  const preferErrors = !result.ok;
  if (call.name === "web.search") {
    const { text, truncated } = summarizeOutput(output, WEB_SEARCH_CAP_CHARS, { preferErrors });
    return text + artifactFooter(result.outputPath, truncated, WEB_SEARCH_CAP_CHARS, "Listing");
  }
  if (["fs.read", "fs.edit", "fs.append", "pdf.read"].includes(call.name)) return fileContext(call, result, output);

  const body = structuredSummary(call, output);
  const reduced = body !== output;
  const shellPreview = call.name === "shell.exec" && result.stats && result.truncated;
  const cap = shellPreview ? DEFAULT_CONTEXT_CAP_CHARS + SUMMARY_OVERHEAD_CHARS : DEFAULT_CONTEXT_CAP_CHARS;
  const { text, truncated } = summarizeOutput(body, cap, { preferErrors });
  const footer = shellPreview
    ? shellPreviewFooter(result)
    : artifactFooter(result.outputPath, truncated || reduced, cap, "Output");
  if (!reduced) return text + footer;
  const note = result.outputPath
    ? "\n(Structured hit summary above.)"
    : "\n(Structured hit summary above; filter more at the command next time to shrink the raw log.)";
  return text + footer + note;
}

function structuredSummary(call: ToolCall, output: string): string {
  const command = call.name === "shell.exec" ? String(call.args.command ?? "") : call.name;
  const context = { toolName: call.name, command };
  if (!hasStructuredReducer(context)) return output;
  try {
    return reduceToolOutput(output, context).summary.trim() || output;
  } catch {
    return output;
  }
}

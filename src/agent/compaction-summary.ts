import { stripReasoningMarkers } from "../llm/reasoning-marker.js";
import { requestTokenCalibration } from "../llm/token-estimate-calibration.js";
import { routeOutputTokenLimit } from "../llm/provider-profiles.js";
import type { ProviderId } from "../types.js";
import { nextMarkdownFence } from "./compaction/markdown-fence.js";
import type { CompactionRetryReason } from "./compaction/compaction-prompt.js";
import { DSML_ANY_RE } from "./parser/dsml.js";
import { SQML_MARKER_RE } from "./parser/sqml.js";

export {
  buildCompactionChunkPrompt,
  buildCompactionReducePrompt,
  buildCompactionRetryPrompt,
  buildCompactionUserPrompt,
  buildDirectCompactionPrompt,
  compactionSituation,
  compactionSystemPrompt,
  COMPACTION_SYSTEM_PROMPT,
  type CompactionPromptInput,
  type CompactionPurpose,
  type CompactionRetryReason,
  type CompactionSituation,
  type CompactionSource,
} from "./compaction/compaction-prompt.js";

export const COMPACTION_TRANSCRIPT_CHAR_BUDGET = 48_000;

export const COMPACTION_MAX_COMPLETION_TOKENS = 12_288;

export const COMPACTION_INPUT_SAFETY_TOKENS = 4_096;

export function compactionOutputCeiling(provider: ProviderId | undefined, model: string | undefined): number {
  if (!provider || !model) return Infinity;
  return routeOutputTokenLimit(provider, model) ?? Infinity;
}

export function compactionSinglePassInputBudget(
  contextLimitTokens: number,
  outputCeiling = Infinity,
): number {
  if (!Number.isFinite(contextLimitTokens)) return 0;
  const reserve = Math.min(COMPACTION_MAX_COMPLETION_TOKENS, outputCeiling);
  return Math.max(0, Math.floor(contextLimitTokens) - reserve - COMPACTION_INPUT_SAFETY_TOKENS);
}

export function calibratedCompactionSinglePassInputBudget(
  contextLimitTokens: number,
  provider: ProviderId | undefined,
  model: string | undefined,
): number {
  const nominalInputBudget = compactionSinglePassInputBudget(contextLimitTokens, compactionOutputCeiling(provider, model));
  const calibration = requestTokenCalibration(provider, model);
  return calibration && calibration.ratio > 1
    ? Math.floor(nominalInputBudget / calibration.ratio)
    : nominalInputBudget;
}

export const COMPACTION_MAP_MAX_COMPLETION_TOKENS = 16_384;

export const COMPACTION_CHUNK_CHAR_BUDGET = 64_000;

export const MAX_COMPACTION_CHUNKS = 8;

export function chunkTranscriptForCompaction(
  transcript: string,
  chunkChars = COMPACTION_CHUNK_CHAR_BUDGET,
  maxChunks = MAX_COMPACTION_CHUNKS,
): string[] {
  const text = transcript.trim();
  if (!text) return [];
  const size = Math.max(chunkChars, Math.ceil(text.length / maxChunks));
  if (text.length <= size) return [text];
  const chunks: string[] = [];
  let index = 0;
  while (index < text.length) {
    if (chunks.length === maxChunks - 1) {
      chunks.push(text.slice(index));
      break;
    }
    const hardEnd = Math.min(text.length, index + size);
    let end = hardEnd;
    if (hardEnd < text.length) {
      const boundary = text.lastIndexOf("\n\n", hardEnd);
      if (boundary > index + Math.floor(size * 0.5)) end = boundary;
    }
    chunks.push(text.slice(index, end));
    index = end;
  }
  return chunks.map((chunk) => chunk.trim()).filter((chunk) => chunk.length > 0);
}

export function trimTranscriptForCompaction(
  transcript: string,
  budget = COMPACTION_TRANSCRIPT_CHAR_BUDGET,
): string {
  if (transcript.length <= budget) return transcript;
  const head = Math.floor(budget * 0.35);
  const tail = budget - head - 80;
  return (
    transcript.slice(0, head) +
    "\n\n[... middle of session omitted for length ...]\n\n" +
    transcript.slice(-tail)
  );
}



export function normalizeCompactionSummary(summary: string): string {
  const seenBullets = new Set<string>();
  const parents: { indent: number; text: string }[] = [];
  const output: string[] = [];
  for (const line of stripReasoningMarkers(summary)
    .replace(/\r\n?/g, "\n")
    .split("\n")) {
    const trimmed = line.trim();
    if (/^#{1,6}\s/.test(trimmed)) {
      seenBullets.clear();
      parents.length = 0;
    }
    const bullet = /^(?:[-*+]|\d+[.)])\s+(.+)$/.exec(trimmed);
    if (bullet) {
      const indent = line.length - line.trimStart().length;
      while (parents.length && parents.at(-1)!.indent >= indent) parents.pop();
      const text = bullet[1]!.trim();
      const key = JSON.stringify([parents.map((parent) => parent.text), indent, text]);
      parents.push({ indent, text });
      if (seenBullets.has(key)) continue;
      seenBullets.add(key);
    }
    if (!trimmed && output[output.length - 1]?.trim() === "") continue;
    output.push(line.replace(/[ \t]+$/g, ""));
  }
  return output.join("\n").trim();
}

const MARKDOWN_HEADING = /^#{1,6}(?:\s|$)/;
const EMPTY_LIST_ITEM = /^(?:[-*+]|\d{1,9}[.)])$/;
const OPTIONAL_ISSUES_HEADING = /^##\s+issues\s+and\s+risks$/i;

function incompleteSummaryStructure(summary: string): string | undefined {
  let fence: string | undefined;
  let last = "";
  for (const line of summary.split("\n")) {
    fence = nextMarkdownFence(line, fence);
    const trimmed = line.trim();
    if (trimmed && !OPTIONAL_ISSUES_HEADING.test(trimmed)) last = trimmed;
  }
  if (fence) return "unclosed Markdown code fence";
  if (!last || MARKDOWN_HEADING.test(last)) return "trailing heading has no body";
  if (EMPTY_LIST_ITEM.test(last)) return "trailing list item has no body";
  return undefined;
}

export interface CompactionSummaryIssue {
  readonly reason: CompactionRetryReason;
  readonly description: string;
}

export function compactionSummaryIssue(summary: string): CompactionSummaryIssue | undefined {
  if (!summary.trim()) return { reason: "reasoning-only", description: "model returned no visible summary" };
  if (looksLikeTranscriptReplay(summary)) return { reason: "replayed", description: "model replayed the transcript" };
  const detail = incompleteSummaryStructure(summary);
  return detail ? { reason: "incomplete", description: `model returned an incomplete summary (${detail})` } : undefined;
}

export function assertUsableCompactionSummary(summary: string): void {
  const issue = compactionSummaryIssue(summary);
  if (issue) throw compactionSummaryError(issue.description);
}

export function compactionSummaryError(description: string): Error {
  return new Error(`compaction failed: ${description} — original context retained`);
}

const OUTPUT_LIMIT_REASONS = new Set(["length", "max_tokens", "max_output_tokens", "model_context_window_exceeded"]);
const NORMAL_FINISH_REASONS = new Set(["stop", "end_turn", "stop_sequence", "completed", "tool_calls"]);

export function isCompactionCompletionTruncated(
  response: {
    finishReason?: string | undefined;
    usage?: { completionTokens?: number | undefined } | undefined;
  },
  maxTokens: number,
): boolean {
  const finish = response.finishReason?.toLowerCase() ?? "";
  if (OUTPUT_LIMIT_REASONS.has(finish)) return true;
  if (NORMAL_FINISH_REASONS.has(finish)) return false;
  const used = response.usage?.completionTokens;
  return typeof used === "number" && used >= Math.max(1, maxTokens - 32);
}

const RAW_REPLAY_MARKERS = [/[\ue000\ue001]/];

const HARD_REPLAY_MARKERS = [
  /^[ \t]*(?:TOOL:[ \t]*)?Tool [^\n]+ result \(\s*exit\s*=\s*-?\d+\s*,\s*ok\s*=\s*(?:true|false)\s*\):/im,
  /<tool_calls?(?::[^>]+)?>|<arg_key>|<arg_value>|<\/tool_call/i,
  /<\|tool_(?:calls_section|call|call_argument)_(?:begin|end)\|>/i,
  /<[|｜]+tool[_▁](?:calls?[_▁](?:begin|end)|sep)[|｜]+>/i,
  DSML_ANY_RE,
  SQML_MARKER_RE,
  /<[|｜]+(?:open|close|sep)[|｜]+>/i,
  /^[ \t]*(?:Wrote [^\n]+ )?bytes\s*=\s*\d+\s+lines\s*=\s*\d+\b/im,
];

const TRANSCRIPT_LINE_MARKERS = [
  /^[ \t]*TOOL:[ \t]*Tool\b/im,
  /^[ \t]*\[tools:[ \t]/im,
];

const SOFT_REPLAY_MARKERS = [
  /^\s*TOOL:\s*Tool\b/im,
  /\[tools:\s/i,
  /\bLet me continue\b/i,
  /\bTask t\d+:/,
];

function backtickRunLength(line: string, start: number): number {
  let end = start;
  while (line[end] === "`") end += 1;
  return end - start;
}

function findClosingBackticks(line: string, start: number, width: number): number {
  let index = start;
  while (index < line.length) {
    if (line[index] !== "`") {
      index += 1;
      continue;
    }
    const run = backtickRunLength(line, index);
    if (run === width) return index + run;
    index += run;
  }
  return -1;
}

function stripInlineCode(line: string): string {
  if (!line.includes("`")) return line;
  let result = "";
  let index = 0;
  while (index < line.length) {
    if (line[index] !== "`") {
      result += line[index];
      index += 1;
      continue;
    }
    const run = backtickRunLength(line, index);
    const close = findClosingBackticks(line, index + run, run);
    result += close < 0 ? line.slice(index, index + run) : " ";
    index = close < 0 ? index + run : close;
  }
  return result;
}

function splitMarkdownCode(summary: string): { outsideFences: string[]; structured: boolean } {
  const outsideFences: string[] = [];
  let fence: string | undefined;
  let headings = 0;
  let bodyLines = 0;
  for (const line of summary.split("\n")) {
    const previousFence = fence;
    fence = nextMarkdownFence(line, fence);
    if (previousFence || fence) continue;
    outsideFences.push(line);
    const trimmed = line.trim();
    if (/^##\s+\S/.test(trimmed)) headings += 1;
    else if (trimmed && !MARKDOWN_HEADING.test(trimmed)) bodyLines += 1;
  }
  return { outsideFences, structured: headings >= 2 && bodyLines >= 2 };
}

export function looksLikeTranscriptReplay(summary: string): boolean {
  if (RAW_REPLAY_MARKERS.some((re) => re.test(summary))) return true;
  const { outsideFences, structured } = splitMarkdownCode(summary);
  const sourceLines = structured ? outsideFences : summary.split("\n");
  const inspected = sourceLines.map(stripInlineCode).join("\n");
  if (HARD_REPLAY_MARKERS.some((re) => re.test(inspected))) return true;
  const markers = structured ? TRANSCRIPT_LINE_MARKERS : SOFT_REPLAY_MARKERS;
  return markers.filter((re) => re.test(inspected)).length >= 2;
}

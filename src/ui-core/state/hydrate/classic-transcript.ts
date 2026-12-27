import { assistantMarkupText } from "../../../agent/parser/assistant-markup.js";
import { shouldHideQuietMetaToolInChat } from "../../../app/adapters/quiet-meta-tools.js";
import { asToolCallId } from "../../../app/events/app-event.js";
import type { ToolCallId } from "../../../app/events/app-event.js";
import type { TranscriptItem as ClassicTranscriptItem } from "../../../app/ports/transcript-item.js";
import { EMPTY_TRANSCRIPT_STATE } from "../transcript-types.js";
import { flattenTranscriptHistory } from "../transcript-history.js";
import { validLineChangeTotals } from "../../../app/controllers/session-changes.js";
import { validGenerationMetrics } from "../../../llm/generation-metrics.js";
import { formatTurnEndNotice, parseTurnEndFromSummary, TURN_END_TOOL_NAME } from "../../../agent/turn-end.js";
import type { CompactedItem, NoticeItem, ThinkingItem, ToolItem, ToolStatus, TranscriptItem, TranscriptState, TurnSummaryItem } from "../transcript-types.js";

export interface HydrateResult {
  readonly state: TranscriptState;
  readonly toolOutputs: ReadonlyMap<ToolCallId, string>;
}

function mapToolStatus(status: string | undefined): ToolStatus {
  if (status === "blocked" || status === "queued") return status;
  if (status === "fail" || status === "failed") return "failed";
  return "ok";
}

type Saved<K extends ClassicTranscriptItem["kind"]> = Extract<ClassicTranscriptItem, { kind: K }>;
type Base = Pick<TranscriptItem, "id" | "sequence" | "turnId" | "timestamp">;

function finite(value: number | undefined): number | undefined {
  return Number.isFinite(value) ? value : undefined;
}

function restoredTimes(raw: Saved<"thinking" | "compacted">) {
  const startedAt = finite(raw.startedAt);
  const endedAt = finite(raw.endedAt);
  return {
    ...(startedAt !== undefined ? { timestamp: startedAt, startedAt } : {}),
    ...(endedAt !== undefined ? { endedAt } : {}),
  };
}

function restoredThinking(base: Base, raw: Saved<"thinking">): ThinkingItem | undefined {
  const content = assistantMarkupText(raw.content ?? "");
  const tokens = raw.privateReasoningTokens;
  const privateReasoningTokens = typeof tokens === "number" && tokens > 0 ? tokens : undefined;
  if (!content.trim() && !privateReasoningTokens) return undefined;
  return {
    ...base, ...restoredTimes(raw), kind: "thinking", content, streaming: false,
    ...(privateReasoningTokens ? { privateReasoningTokens } : {}),
  };
}

function restoredTool(base: Base, raw: Saved<"tool">, toolOutputs: Map<ToolCallId, string>): ToolItem | NoticeItem | undefined {
  const toolCallId = asToolCallId(base.id);
  const chatStatus = mapToolStatus(raw.status);
  const name = raw.name ?? "tool";
  if (name === TURN_END_TOOL_NAME) {
    if (chatStatus !== "ok") return undefined;
    const parsed = parseTurnEndFromSummary(raw.summary ?? raw.output ?? "");
    const text = parsed ? formatTurnEndNotice(parsed) : (raw.summary ?? raw.output ?? "turn.end").split("\n")[0]!.trim();
    return { ...base, kind: "notice", level: "info", text, tone: "turn-end" };
  }
  if (shouldHideQuietMetaToolInChat(name, chatStatus)) return undefined;
  const output = typeof raw.output === "string" ? raw.output : "";
  if (output) toolOutputs.set(toolCallId, output);
  const timestamp = finite(raw.timestamp) ?? base.timestamp;
  const duration = finite(raw.durationMs);
  const endedAt = finite(raw.endedAt) ?? (duration === undefined ? undefined : timestamp + Math.max(0, duration));
  return {
    ...base, timestamp, kind: "tool", toolCallId, name,
    argsDisplay: raw.argsDisplay ?? "", status: chatStatus, exitCode: raw.exitCode,
    summary: raw.summary, artifactPath: raw.artifactPath, reason: undefined,
    outputBytes: Buffer.byteLength(output, "utf8"), endedAt,
    fileChanges: Array.isArray(raw.fileChanges) ? raw.fileChanges : undefined,
  };
}

function restoredCompaction(base: Base, raw: Saved<"compacted">): CompactedItem {
  const originals = Array.isArray(raw.originalItems) ? raw.originalItems : [];
  return {
    ...base, ...restoredTimes(raw), kind: "compacted",
    summary: raw.summary ?? "Compacted context", beforeTokens: raw.beforeTokens ?? 0,
    afterTokens: raw.afterTokens,
    ...(raw.afterMeasurement ? { afterMeasurement: raw.afterMeasurement } : {}),
    ...(raw.measurement ? { measurement: raw.measurement } : {}),
    ...(raw.error ? { error: raw.error } : {}),
    ...(originals.length ? { originalItems: originals } : {}),
  };
}

function restoredSummary(base: Base, raw: Saved<"turn-summary">): TurnSummaryItem {
  const tokens = finite(raw.tokens);
  return {
    ...base, timestamp: finite(raw.timestamp) ?? base.timestamp, kind: "turn-summary",
    ...(validLineChangeTotals(raw.changes) ? { changes: { added: raw.changes.added, removed: raw.changes.removed } } : {}),
    ...(validGenerationMetrics(raw.generation) ? { generation: { outputTokens: raw.generation.outputTokens, durationMs: raw.generation.durationMs } } : {}),
    ...(tokens !== undefined && tokens > 0 ? { tokens: Math.floor(tokens) } : {}),
    durationMs: finite(raw.durationMs) ?? 0,
    status: raw.status === "aborted" || raw.status === "error" ? raw.status : "completed",
  };
}

function restoredItem(base: Base, raw: ClassicTranscriptItem, toolOutputs: Map<ToolCallId, string>): TranscriptItem | undefined {
  switch (raw.kind) {
    case "user": return { ...base, kind: "user", text: raw.text ?? "" };
    case "assistant": {
      const text = assistantMarkupText(raw.text ?? "");
      return text.trim() ? { ...base, kind: "assistant", text, streaming: false } : undefined;
    }
    case "thinking": return restoredThinking(base, raw);
    case "tool": return restoredTool(base, raw, toolOutputs);
    case "compacted": return restoredCompaction(base, raw);
    case "turn-summary": return restoredSummary(base, raw);
    case "notice":
      if (raw.tone !== "turn-end") return undefined;
      return { ...base, kind: "notice", level: raw.level, text: raw.text, tone: "turn-end" };
    default: return undefined;
  }
}

export function hydrateFromClassicTranscript(items: readonly ClassicTranscriptItem[]): HydrateResult {
  const order: string[] = [];
  const byId = new Map<string, TranscriptItem>();
  const toolOutputs = new Map<ToolCallId, string>();
  let sequence = 0;
  for (const raw of flattenTranscriptHistory(items)) {
    sequence += 1;
    const id = raw.id || `hist-${sequence}`;
    const item = restoredItem({ id, sequence, turnId: undefined, timestamp: sequence }, raw, toolOutputs);
    if (!item) continue;
    byId.set(id, item);
    order.push(id);
  }
  const state = order.length ? { ...EMPTY_TRANSCRIPT_STATE, order, byId } : EMPTY_TRANSCRIPT_STATE;
  return { state, toolOutputs };
}

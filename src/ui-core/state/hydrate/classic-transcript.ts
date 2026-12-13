import { assistantMarkupText } from "../../../agent/parser/assistant-markup.js";
import { shouldHideQuietMetaToolInChat } from "../../../app/adapters/quiet-meta-tools.js";
import { asToolCallId } from "../../../app/events/app-event.js";
import type { ToolCallId } from "../../../app/events/app-event.js";
import type { TranscriptItem as ClassicTranscriptItem } from "../../../app/ports/transcript-item.js";
import { EMPTY_TRANSCRIPT_STATE } from "../transcript-types.js";
import { flattenTranscriptHistory } from "../transcript-history.js";
import { validLineChangeTotals } from "../../../app/controllers/session-changes.js";
import { validGenerationMetrics } from "../../../llm/generation-metrics.js";
import type { AssistantItem, CompactedItem, ThinkingItem, ToolItem, ToolStatus, TranscriptItem, TranscriptState, TurnSummaryItem, UserItem } from "../transcript-types.js";

export interface HydrateResult {
  readonly state: TranscriptState;
  readonly toolOutputs: ReadonlyMap<ToolCallId, string>;
}

function mapToolStatus(status: string | undefined): ToolStatus {
  if (
    status === "ok" ||
    status === "running" ||
    status === "blocked" ||
    status === "queued"
  ) {
    return status;
  }
  if (status === "fail" || status === "failed") return "failed";
  return "ok";
}

export function hydrateFromClassicTranscript(
  items: readonly ClassicTranscriptItem[],
): HydrateResult {
  const order: string[] = [];
  const byId = new Map<string, TranscriptItem>();
  const toolOutputs = new Map<ToolCallId, string>();
  let sequence = 0;

  for (const raw of flattenTranscriptHistory(items)) {
    sequence += 1;
    const id = raw.id || `hist-${sequence}`;
    const base = {
      id,
      sequence,
      turnId: undefined as undefined,
      timestamp: sequence,
    };

    switch (raw.kind) {
      case "user": {
        const item: UserItem = { ...base, kind: "user", text: raw.text ?? "" };
        byId.set(id, item);
        order.push(id);
        break;
      }
      case "assistant": {
        const text = assistantMarkupText(raw.text ?? "");
        if (!text.trim()) break;
        const item: AssistantItem = {
          ...base,
          kind: "assistant",
          text,
          streaming: false,
        };
        byId.set(id, item);
        order.push(id);
        break;
      }
      case "thinking": {
        const content = assistantMarkupText(raw.content ?? "");
        const privateReasoningTokens = typeof raw.privateReasoningTokens === "number" && raw.privateReasoningTokens > 0
          ? raw.privateReasoningTokens
          : undefined;
        if (!content.trim() && !privateReasoningTokens) break;
        const startedAt =
          typeof raw.startedAt === "number" && Number.isFinite(raw.startedAt)
            ? raw.startedAt
            : undefined;
        const endedAt =
          typeof raw.endedAt === "number" && Number.isFinite(raw.endedAt)
            ? raw.endedAt
            : undefined;
        const item: ThinkingItem = {
          ...base,
          ...(startedAt !== undefined ? { timestamp: startedAt, startedAt } : {}),
          kind: "thinking",
          content,
          streaming: false,
          ...(privateReasoningTokens ? { privateReasoningTokens } : {}),
          ...(endedAt !== undefined ? { endedAt } : {}),
        };
        byId.set(id, item);
        order.push(id);
        break;
      }
      case "tool": {
        const toolCallId = asToolCallId(id);
        const status = mapToolStatus(raw.status);
        const name = raw.name ?? "tool";
        const chatStatus = status === "running" ? "ok" : status;
        if (shouldHideQuietMetaToolInChat(name, chatStatus)) break;
        const output = typeof raw.output === "string" ? raw.output : "";
        if (output) toolOutputs.set(toolCallId, output);
        const rawChanges = (raw as { fileChanges?: unknown }).fileChanges;
        const rawStamp = (raw as { timestamp?: unknown }).timestamp;
        const rawEnded = (raw as { endedAt?: unknown }).endedAt;
        const rawDur = (raw as { durationMs?: unknown }).durationMs;
        const restoredTimestamp =
          typeof rawStamp === "number" && Number.isFinite(rawStamp) ? rawStamp : base.timestamp;
        let restoredEndedAt: number | undefined;
        if (typeof rawEnded === "number" && Number.isFinite(rawEnded)) restoredEndedAt = rawEnded;
        else if (typeof rawDur === "number" && Number.isFinite(rawDur)) restoredEndedAt = restoredTimestamp + Math.max(0, rawDur);
        const item: ToolItem = {
          ...base,
          timestamp: restoredTimestamp,
          kind: "tool",
          toolCallId,
          name,
          argsDisplay: raw.argsDisplay ?? "",
          status: chatStatus,
          exitCode: raw.exitCode,
          summary: raw.summary,
          artifactPath: raw.artifactPath,
          reason: undefined,
          outputBytes: Buffer.byteLength(output, "utf8"),
          fileChanges: Array.isArray(rawChanges)
            ? (rawChanges as ToolItem["fileChanges"])
            : undefined,
          ...(restoredEndedAt !== undefined ? { endedAt: restoredEndedAt } : {}),
        };
        byId.set(id, item);
        order.push(id);
        break;
      }
      case "notice":
        break;
      case "compacted": {
        const startedAt =
          typeof raw.startedAt === "number" && Number.isFinite(raw.startedAt)
            ? raw.startedAt
            : undefined;
        const endedAt =
          typeof raw.endedAt === "number" && Number.isFinite(raw.endedAt)
            ? raw.endedAt
            : undefined;
        const rawOriginals = Array.isArray(raw.originalItems)
          ? raw.originalItems
          : [];
        const item: CompactedItem = {
          ...base,
          ...(startedAt !== undefined ? { timestamp: startedAt, startedAt } : {}),
          kind: "compacted",
          summary: raw.summary ?? "Compacted context",
          beforeTokens: raw.beforeTokens ?? 0,
          afterTokens: raw.afterTokens,
          ...(raw.measurement ? { measurement: raw.measurement } : {}),
          ...(raw.error ? { error: raw.error } : {}),
          ...(endedAt !== undefined ? { endedAt } : {}),
          ...(rawOriginals.length > 0 ? { originalItems: rawOriginals } : {}),
        };
        byId.set(id, item);
        order.push(id);
        break;
      }
      case "turn-summary": {
        const rawStamp = raw.timestamp;
        const rawDur = raw.durationMs;
        const item: TurnSummaryItem = {
          ...base,
          ...(typeof rawStamp === "number" && Number.isFinite(rawStamp)
            ? { timestamp: rawStamp }
            : {}),
          kind: "turn-summary",
          ...(validLineChangeTotals(raw.changes) ? { changes: { added: raw.changes.added, removed: raw.changes.removed } } : {}),
          ...(validGenerationMetrics(raw.generation) ? { generation: { outputTokens: raw.generation.outputTokens, durationMs: raw.generation.durationMs } } : {}),
          ...(typeof raw.tokens === "number" && Number.isFinite(raw.tokens) && raw.tokens > 0 ? { tokens: Math.floor(raw.tokens) } : {}),
          durationMs:
            typeof rawDur === "number" && Number.isFinite(rawDur) ? rawDur : 0,
          status:
            raw.status === "aborted" || raw.status === "error"
              ? raw.status
              : "completed",
        };
        byId.set(id, item);
        order.push(id);
        break;
      }
      case "plan":
        break;
      default:
        break;
    }
  }

  if (order.length === 0) {
    return { state: EMPTY_TRANSCRIPT_STATE, toolOutputs };
  }

  return {
    state: {
      ...EMPTY_TRANSCRIPT_STATE,
      order,
      byId,
      lastSequence: 0,
    },
    toolOutputs,
  };
}

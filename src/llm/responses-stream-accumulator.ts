import type { CompletionRequest } from "../types.js";
import { asRecord } from "./catalog-facts.js";
import { toWireName } from "./tool-protocol.js";
import { wireToolArguments } from "./tool-wire/argument-repair.js";
import { normalizeTokenUsage, withReasoningObservation } from "./token-usage.js";
import { mergeResponsesUsageCounters, type ResponsesUsageCounters } from "./responses-usage.js";
import type { TokenUsage } from "./token-usage.js";
import { emitStreamReasoningArtifacts, type DeferredReasoning } from "./stream-events.js";
import type { StreamTerminalProof } from "./provider-profile.js";
import type { ResponsesDialectConfig } from "./responses-config.js";
import {
  parseResponsesOutput,
  responsesReasoningArtifacts,
} from "./responses-parse.js";
import type {
  ParsedResponsesOutput,
  ResponsesReasoningItemPosition,
  ToolCallAccumulator,
} from "./responses-parse.js";
import type { StreamIdleWatchdog } from "./responses-stream-watchdog.js";

export interface StreamAccumulator {
  full: string;
  visible: string;
  readonly visibleParts: Map<string, string>;
  reasoningSeen: string;
  finishReason: string | undefined;
  sawTerminalProof: StreamTerminalProof | undefined;
  streamUsage: TokenUsage | undefined;
  usageCounters: ResponsesUsageCounters;
  responseId: string | undefined;
  readonly toolCallState: Map<string, ToolCallAccumulator>;
  readonly outputIndexToItemId: Map<number, string>;
  readonly outputIndexToToolCallIndex: Map<number, number>;
  readonly reasoningItems: Array<Record<string, unknown>>;
  readonly reasoningItemSequences: number[];
  readonly reasoningItemToolCallIndices: Array<number | undefined>;
  readonly reasoningItemIndexes: Map<string, number>;
  readonly outputItems: Map<number, Record<string, unknown>>;
}

export function newStreamAccumulator(): StreamAccumulator {
  return {
    full: "",
    visible: "",
    visibleParts: new Map(),
    reasoningSeen: "",
    finishReason: undefined,
    sawTerminalProof: undefined,
    streamUsage: undefined,
    usageCounters: {},
    responseId: undefined,
    toolCallState: new Map(),
    outputIndexToItemId: new Map(),
    outputIndexToToolCallIndex: new Map(),
    reasoningItems: [],
    reasoningItemSequences: [],
    reasoningItemToolCallIndices: [],
    reasoningItemIndexes: new Map(),
    outputItems: new Map(),
  };
}

export function absorbStreamUsage(state: StreamAccumulator, raw: unknown): void {
  state.usageCounters = mergeResponsesUsageCounters(state.usageCounters, raw);
  state.streamUsage = normalizeTokenUsage({ ...state.usageCounters, exact: true });
}

export function noteReasoningItem(
  state: StreamAccumulator,
  item: Record<string, unknown>,
  sequence?: number | undefined,
  toolCallIndex?: number | undefined,
): void {
  const encrypted =
    typeof item.encrypted_content === "string" ? item.encrypted_content : "";
  if (!encrypted) return;
  const id = typeof item.id === "string" ? item.id : undefined;
  const key = id ?? encrypted.slice(0, 64);
  const existingIndex = state.reasoningItemIndexes.get(key);
  if (existingIndex !== undefined) {
    state.reasoningItems[existingIndex] = { ...item };
    if (sequence !== undefined)
      state.reasoningItemSequences[existingIndex] = sequence;
    if (toolCallIndex !== undefined) {
      state.reasoningItemToolCallIndices[existingIndex] = toolCallIndex;
    }
    return;
  }
  state.reasoningItemIndexes.set(key, state.reasoningItems.length);
  state.reasoningItems.push({ ...item });
  state.reasoningItemSequences.push(sequence ?? Number.MAX_SAFE_INTEGER);
  state.reasoningItemToolCallIndices.push(toolCallIndex);
}

function reasoningItemPositionsFor(
  state: StreamAccumulator,
): ResponsesReasoningItemPosition[] {
  const toolCallSequences = [...state.outputIndexToToolCallIndex.entries()]
    .map(([sequence, toolCallIndex]) => ({ sequence, toolCallIndex }))
    .sort((left, right) => left.sequence - right.sequence);
  return state.reasoningItemSequences.map((sequence, index) => {
    const storedToolCallIndex = state.reasoningItemToolCallIndices[index];
    if (storedToolCallIndex !== undefined) {
      return { sequence, toolCallIndex: storedToolCallIndex };
    }
    const followingTool = toolCallSequences.find(
      (toolCall) => toolCall.sequence > sequence,
    );
    return followingTool
      ? { sequence, toolCallIndex: followingTool.toolCallIndex }
      : { sequence };
  });
}

function absorbFinalText(ctx: StreamEventContext, text: string): void {
  if (!text) return;
  const { state } = ctx;
  if (ctx.config.providerId !== "subq") {
    if (!state.visible.trim()) ctx.emitVisible(text);
    return;
  }
  if (text.startsWith(state.visible)) {
    const suffix = text.slice(state.visible.length);
    if (suffix) ctx.emitVisible(suffix);
    return;
  }
  state.full = text;
}

function absorbFinalCalls(ctx: StreamEventContext, calls: ParsedResponsesOutput["toolCalls"]): void {
  const { toolCallState } = ctx.state;
  if (ctx.config.providerId === "subq") toolCallState.clear();
  const existing = new Set([...toolCallState.values()].map((call) => call.callId));
  for (const call of calls) {
    if (existing.has(call.id)) continue;
    toolCallState.set(call.id, {
      id: call.id,
      callId: call.id,
      name: toWireName(call.name),
      arguments: wireToolArguments(call.rawArguments, call.args),
    });
    existing.add(call.id);
  }
}

function absorbFinalReasoning(ctx: StreamEventContext, out: ParsedResponsesOutput): void {
  const { state } = ctx;
  for (const [index, item] of out.reasoningItems.entries()) {
    const position = out.reasoningItemPositions[index];
    noteReasoningItem(state, item, position?.sequence, position?.toolCallIndex);
  }
  const summary = out.reasoningSummary;
  if (!summary || state.reasoningSeen.includes(summary)) return;
  const remaining = summary.startsWith(state.reasoningSeen) ? summary.slice(state.reasoningSeen.length) : summary;
  ctx.emitReasoningDelta(remaining, state.reasoningSeen.trim() ? undefined : { kind: "summary" });
}

export function absorbResponseOutput(ctx: StreamEventContext, resp: Record<string, unknown>): void {
  const output = Array.isArray(resp.output) ? resp.output : [];
  for (const [index, value] of output.entries()) {
    const item = asRecord(value);
    if (item) ctx.state.outputItems.set(index, item);
  }
  const out = parseResponsesOutput({ output }, ctx.config.reasoningContent);
  absorbFinalReasoning(ctx, out);
  absorbFinalText(ctx, out.text);
  absorbFinalCalls(ctx, out.toolCalls);
}

export function streamReasoningReplay(
  config: ResponsesDialectConfig,
  model: string,
  state: StreamAccumulator,
  onStreamEvent: CompletionRequest["onStreamEvent"],
): Record<string, unknown> {
  if (!state.reasoningSeen.trim() && !state.reasoningItems.length) return {};
  if (!state.reasoningItems.length) {
    return { reasoningBlock: { text: state.reasoningSeen } };
  }
  const positions = reasoningItemPositionsFor(state);
  const reasoningArtifacts = responsesReasoningArtifacts(
    config,
    model,
    state.reasoningItems,
    positions,
  );
  emitStreamReasoningArtifacts(onStreamEvent, reasoningArtifacts);
  return {
    reasoningBlock: { text: state.reasoningSeen, items: state.reasoningItems },
    ...(reasoningArtifacts ? { reasoningArtifacts } : {}),
  };
}

export function streamUsageResult(
  state: StreamAccumulator,
  thinkingEnabled?: boolean | undefined,
): { usage: TokenUsage } | Record<string, never> {
  const usage = withReasoningObservation(
    state.streamUsage,
    thinkingEnabled !== false && Boolean(state.reasoningSeen.trim()),
  );
  return usage ? { usage } : {};
}

export interface StreamEventContext {
  config: ResponsesDialectConfig;
  model: string;
  request: CompletionRequest;
  state: StreamAccumulator;
  watchdog: StreamIdleWatchdog;
  emitVisible: (text: string) => void;
  emitReasoningDelta: (text: string, deferred?: DeferredReasoning) => void;
}

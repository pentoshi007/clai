import { observeToolArguments } from "./generation-context.js";
import type { CompletionResult, NativeToolCall } from "../types.js";
import { ProviderError } from "./http.js";
import { ChatShapedResponsesPayload } from "./responses-shape.js";
import { fromWireName } from "./tool-protocol.js";
import { captureResponsesReplay } from "./responses-replay.js";
import { assertResponsesSuccess, responsesError } from "./responses-error.js";
import { asRecord } from "./catalog-facts.js";
import { dispatchVisibleText } from "./responses/visible-text.js";
import type { ResponsesDialectConfig } from "./responses-config.js";
import {
  collectDoneToolCalls,
  hasUnfinishedOutput,
  responseInterruption,
} from "./responses-parse.js";
import type { ToolCallAccumulator } from "./responses-parse.js";
import { responsesPrivateReasoningNote } from "./responses-http.js";
import {
  absorbResponseOutput,
  absorbStreamUsage,
  streamReasoningReplay,
  streamUsageResult,
} from "./responses-stream-accumulator.js";
import type { StreamEventContext } from "./responses-stream-accumulator.js";
import {
  handleOutputItemAdded,
  handleOutputItemDone,
} from "./responses/item-events.js";

export function applyFunctionCallDoneFields(
  state: ToolCallAccumulator,
  item: Record<string, unknown>,
): void {
  if (
    typeof item.arguments === "string" &&
    item.arguments.length > state.arguments.length
  ) {
    state.arguments = item.arguments as string;
  }
  if (typeof item.name === "string" && !state.name)
    state.name = item.name as string;
  if (typeof item.call_id === "string" && !state.callId) {
    state.callId = item.call_id as string;
  }
}

function handleFunctionArgsDelta(
  ctx: StreamEventContext,
  parsed: Record<string, unknown>,
): void {
  const delta = typeof parsed.delta === "string" ? parsed.delta : "";
  const calls = ctx.state.toolCallState;
  const targetId = resolveFunctionArgsTarget(ctx, parsed);
  if (targetId) {
    applyFunctionArgsDelta(ctx, targetId, delta);
    observeToolArguments([...calls.keys()].indexOf(targetId), calls.get(targetId)!.arguments);
    return;
  }
  const last = [...calls.values()].pop();
  if (!delta || !last) return;
  last.arguments += delta;
  observeToolArguments(calls.size - 1, last.arguments);
  ctx.watchdog.resetIdleTimer();
}

function resolveFunctionArgsTarget(
  ctx: StreamEventContext,
  parsed: Record<string, unknown>,
): string | undefined {
  const itemId =
    typeof parsed.item_id === "string"
      ? parsed.item_id
      : typeof parsed.itemId === "string"
        ? parsed.itemId
        : undefined;
  if (itemId) return itemId;
  if (typeof parsed.output_index === "number") {
    return ctx.state.outputIndexToItemId.get(parsed.output_index);
  }
  return undefined;
}

function applyFunctionArgsDelta(
  ctx: StreamEventContext,
  targetId: string,
  delta: string,
): void {
  const state = ctx.state.toolCallState.get(targetId);
  if (!state) {
    ctx.state.toolCallState.set(targetId, {
      id: targetId,
      callId: targetId,
      name: "",
      arguments: delta,
    });
    ctx.watchdog.resetIdleTimer();
    return;
  }
  state.arguments += delta;
  ctx.watchdog.resetIdleTimer();
  if (ctx.request.onToolCallDelta) {
    const canonical = state.name
      ? (fromWireName(state.name) ?? state.name)
      : undefined;
    ctx.request.onToolCallDelta({
      index: [...ctx.state.toolCallState.keys()].indexOf(targetId),
      ...(state.callId ? { id: state.callId } : {}),
      ...(canonical ? { name: canonical } : {}),
      argumentsBytes: state.arguments.length,
    });
  }
}

function resolveArgsDoneTarget(
  ctx: StreamEventContext,
  parsed: Record<string, unknown>,
): string | undefined {
  if (typeof parsed.item_id === "string") return parsed.item_id;
  if (typeof parsed.output_index === "number") {
    return ctx.state.outputIndexToItemId.get(parsed.output_index);
  }
  return undefined;
}

function assignArgsDone(
  ctx: StreamEventContext,
  targetId: string | undefined,
  args: string,
): void {
  if (targetId && ctx.state.toolCallState.has(targetId) && args) {
    ctx.state.toolCallState.get(targetId)!.arguments = args;
    return;
  }
  if (args && ctx.state.toolCallState.size > 0) {
    const lastKey = [...ctx.state.toolCallState.keys()].pop()!;
    if (!ctx.state.toolCallState.get(lastKey)!.arguments) {
      ctx.state.toolCallState.get(lastKey)!.arguments = args;
    }
  }
}

function handleFunctionArgsDone(
  ctx: StreamEventContext,
  parsed: Record<string, unknown>,
): void {
  const args =
    typeof parsed.arguments === "string"
      ? parsed.arguments
      : typeof parsed.argument === "string"
        ? parsed.argument
        : "";
  assignArgsDone(ctx, resolveArgsDoneTarget(ctx, parsed), args);
  ctx.watchdog.resetIdleTimer();
}

function terminalResponse(ctx: StreamEventContext, parsed: Record<string, unknown>): Record<string, unknown> {
  const response = asRecord(parsed.response) ?? parsed;
  if (ctx.config.providerId !== "subq") return response;
  assertResponsesSuccess(ctx.config.displayName, response);
  if (Array.isArray(response.output) && response.output.length) return response;
  const finalized = [...ctx.state.outputItems.values()];
  const output = finalized.filter((item) => item.type === "function_call");
  const unfinished = output.length < ctx.state.toolCallState.size || hasUnfinishedOutput(finalized);
  return { ...response, output, ...(unfinished ? { status: "incomplete" } : {}) };
}

function handleTerminalResponse(ctx: StreamEventContext, parsed: Record<string, unknown>, incomplete: boolean): void {
  const { state, config } = ctx;
  const resp = terminalResponse(ctx, parsed);
  state.sawTerminalProof = incomplete ? "response-incomplete" : "response-completed";
  if (typeof resp.id === "string") state.responseId = resp.id;
  absorbStreamUsage(state, resp.usage);
  const status = typeof resp.status === "string" ? resp.status : state.finishReason;
  state.finishReason = responseInterruption(resp, config, incomplete) ?? status;
  absorbResponseOutput(ctx, resp);
}

function dispatchLifecycleEvent(
  ctx: StreamEventContext,
  type: string | undefined,
  parsed: Record<string, unknown>,
): boolean {
  if (type === "response.created" || type === "response.in_progress") {
    const resp = (parsed.response ?? parsed) as Record<string, unknown>;
    if (typeof resp.id === "string") ctx.state.responseId = resp.id;
    return true;
  }
  if (
    type === "response.content_part.added" ||
    type === "response.content_part.done"
  ) {
    return true;
  }
  return false;
}

function dispatchItemEvent(
  ctx: StreamEventContext,
  type: string | undefined,
  parsed: Record<string, unknown>,
): boolean {
  if (type === "response.output_item.added") {
    handleOutputItemAdded(ctx, parsed);
    return true;
  }
  if (type === "response.output_item.done") {
    handleOutputItemDone(ctx, parsed);
    return true;
  }
  return false;
}

function dispatchToolEvent(
  ctx: StreamEventContext,
  type: string | undefined,
  parsed: Record<string, unknown>,
): boolean {
  if (type === "response.function_call_arguments.delta") {
    handleFunctionArgsDelta(ctx, parsed);
    return true;
  }
  if (type === "response.function_call_arguments.done") {
    handleFunctionArgsDone(ctx, parsed);
    return true;
  }
  return false;
}

function dispatchTerminalEvent(
  ctx: StreamEventContext,
  type: string | undefined,
  parsed: Record<string, unknown>,
  payload: string,
): boolean {
  if (type === "response.completed" || type === "response.incomplete") {
    handleTerminalResponse(ctx, parsed, type === "response.incomplete");
    return true;
  }
  if (type !== "response.failed") return false;
  const resp = asRecord(parsed.response) ?? parsed;
  throw responsesError(ctx.config.displayName, resp.error ?? { message: type }, payload, parsed.headers ?? resp.headers);
}

export function dispatchStreamEvent(
  ctx: StreamEventContext,
  parsed: Record<string, unknown>,
  payload: string,
): void {
  if (parsed.error || parsed.type === "error") {
    throw responsesError(ctx.config.displayName, parsed.error ?? parsed, payload, parsed.headers);
  }
  const type = parsed.type as string | undefined;
  if (dispatchVisibleText(ctx, parsed)) return;
  if (dispatchLifecycleEvent(ctx, type, parsed)) return;
  if (dispatchReasoningEvent(ctx, type, parsed)) return;
  if (dispatchItemEvent(ctx, type, parsed)) return;
  if (dispatchToolEvent(ctx, type, parsed)) return;
  if (dispatchTerminalEvent(ctx, type, parsed, payload)) return;
  absorbTrailingUsage(ctx, parsed);
}

function dispatchReasoningEvent(
  ctx: StreamEventContext,
  type: string | undefined,
  parsed: Record<string, unknown>,
): boolean {
  if (
    type === "response.reasoning_summary_text.delta" ||
    type === "response.reasoning_text.delta" ||
    type === "response.reasoning_summary.delta" ||
    type === "response.reasoning.delta"
  ) {
    const delta =
      typeof parsed.delta === "string"
        ? parsed.delta
        : typeof parsed.text === "string"
          ? parsed.text
          : "";
    if (delta) {
      ctx.watchdog.resetIdleTimer();
      ctx.emitReasoningDelta(delta);
    }
    return true;
  }
  if (
    type === "response.reasoning_summary_part.added" ||
    type === "response.reasoning_summary_part.done" ||
    type === "response.reasoning_summary_text.done" ||
    type === "response.reasoning_text.done" ||
    type === "response.reasoning_summary.done" ||
    type === "response.reasoning.done"
  ) {
    const part = parsed.part as Record<string, unknown> | undefined;
    const textVal =
      typeof parsed.text === "string"
        ? parsed.text
        : typeof part?.text === "string"
          ? part.text
          : "";
    if (textVal && !ctx.state.reasoningSeen.includes(textVal)) {
      const remaining = textVal.startsWith(ctx.state.reasoningSeen)
        ? textVal.slice(ctx.state.reasoningSeen.length)
        : textVal;
      if (remaining) {
        ctx.watchdog.resetIdleTimer();
        ctx.emitReasoningDelta(remaining);
      }
    }
    return true;
  }
  return false;
}

function absorbTrailingUsage(
  ctx: StreamEventContext,
  parsed: Record<string, unknown>,
): void {
  if (!parsed.usage) return;
  absorbStreamUsage(ctx.state, parsed.usage);
  if (ctx.state.streamUsage) ctx.watchdog.resetIdleTimer();
}

export function finalizeStreamResult(
  ctx: StreamEventContext,
  toolCalls: NativeToolCall[],
): CompletionResult {
  const { config, model, state, request } = ctx;
  const api = config.providerId === "meta" ? "meta-responses" : "responses";
  const reasoningPart = streamReasoningReplay(config, model, state, request.onStreamEvent);
  const usagePart = streamUsageResult(state);
  const responsesReplay = captureResponsesReplay(config, model,
    [...state.outputItems.entries()].sort(([left], [right]) => left - right).map(([, item]) => item),
  );
  const responseId = config.finishOnTerminalEvent ? state.responseId : undefined;
  const finishReason = streamFinishReason(ctx, toolCalls.length > 0);
  return {
    text: state.full,
    provider: config.providerId,
    model,
    api,
    ...(toolCalls.length ? { toolCalls } : {}),
    ...(finishReason ? { finishReason } : {}),
    ...(responseId ? { responseId } : {}),
    ...usagePart,
    ...reasoningPart,
    ...(responsesReplay ? { responsesReplay } : {}),
  };
}

function streamFinishReason({ config, state }: StreamEventContext, hasToolCalls: boolean): string | undefined {
  if (hasToolCalls) return state.finishReason ?? "tool_calls";
  if (state.visible.trim()) return state.finishReason;
  if (config.providerId === "subq" && state.finishReason === "incomplete") return "incomplete";
  if (state.reasoningSeen.trim() || state.finishReason === "length") return state.finishReason ?? "stop";
  throw new ProviderError(`${config.displayName} completed without a visible answer.`);
}

export function maybeAppendPrivateReasoning(ctx: StreamEventContext): void {
  const { state, config, request } = ctx;
  if (
    !state.reasoningSeen.trim() &&
    state.streamUsage?.reasoningTokens &&
    state.streamUsage.reasoningTokens > 0 &&
    (state.visible.trim() || state.toolCallState.size > 0)
  ) {
    const note = responsesPrivateReasoningNote(
      config,
      request,
      state.streamUsage.reasoningTokens,
    );
    ctx.emitReasoningDelta(note, { kind: "private", tokens: state.streamUsage.reasoningTokens });
  }
}

function decodeResponsesEvent(payload: string, eventType: string | undefined): Record<string, unknown> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const parsed = value as Record<string, unknown>;
  if (typeof parsed.type === "string") return parsed;
  if (parsed.choices !== undefined) throw new ChatShapedResponsesPayload();
  return eventType ? { ...parsed, type: eventType } : parsed;
}

function finishResponsesEventStream(ctx: StreamEventContext): CompletionResult {
  maybeAppendPrivateReasoning(ctx);
  const interrupted = ctx.state.finishReason === "length" || ctx.state.finishReason === "incomplete";
  const discardCalls = ctx.config.providerId === "subq" && interrupted;
  return finalizeStreamResult(ctx, discardCalls ? [] : collectDoneToolCalls(ctx.state.toolCallState));
}

export function processStreamPayload(
  ctx: StreamEventContext,
  payload: string,
  eventType?: string | undefined,
): CompletionResult | undefined {
  const { config, state } = ctx;
  if (payload === "[DONE]") return config.finishOnTerminalEvent ? undefined : finishResponsesEventStream(ctx);
  const parsed = decodeResponsesEvent(payload, eventType);
  if (!parsed) return undefined;
  dispatchStreamEvent(ctx, parsed, payload);
  const proof = state.sawTerminalProof;
  if (!config.finishOnTerminalEvent || !proof || !config.terminalPolicy.proofs.includes(proof)) return undefined;
  return finishResponsesEventStream(ctx);
}

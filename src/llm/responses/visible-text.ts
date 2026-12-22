import { asRecord } from "../catalog-facts.js";
import { responsePartText } from "../responses-parse.js";
import type { StreamEventContext } from "../responses-stream-accumulator.js";

function partKey(ctx: StreamEventContext, event: Record<string, unknown>, contentIndex: unknown): string {
  const part = contentIndex ?? 0;
  if (typeof event.output_index === "number") return `${event.output_index}:${part}`;
  const item = event.item_id ?? asRecord(event.item)?.id;
  if (typeof item !== "string") return `0:${part}`;
  for (const [index, id] of ctx.state.outputIndexToItemId) {
    if (id === item) return `${index}:${part}`;
  }
  const key = `${item}:${part}`;
  if (ctx.state.visibleParts.has(key)) return key;
  return ctx.state.visibleParts.has(`0:${part}`) ? `0:${part}` : key;
}

function appendPart(ctx: StreamEventContext, key: string, value: unknown, delta: boolean): void {
  if (typeof value !== "string" || !value) return;
  const parts = ctx.state.visibleParts;
  const previous = parts.get(key) ?? "";
  if (!delta && !value.startsWith(previous)) return;
  const suffix = delta ? value : value.slice(previous.length);
  if (!suffix) return;
  parts.set(key, previous + suffix);
  ctx.watchdog.resetIdleTimer();
  ctx.emitVisible(suffix);
}

function finishMessage(ctx: StreamEventContext, event: Record<string, unknown>): void {
  const item = asRecord(event.item);
  if (item?.type !== "message" || item.role !== "assistant" || !Array.isArray(item.content)) return;
  for (const [index, part] of item.content.entries()) {
    appendPart(ctx, partKey(ctx, event, index), responsePartText(part), false);
  }
}

function visibleDelta(ctx: StreamEventContext, event: Record<string, unknown>): void {
  if (ctx.config.providerId === "subq") {
    appendPart(ctx, partKey(ctx, event, event.content_index), event.delta, true);
    return;
  }
  if (typeof event.delta !== "string" || !event.delta) return;
  ctx.watchdog.resetIdleTimer();
  ctx.emitVisible(event.delta);
}

export function dispatchVisibleText(ctx: StreamEventContext, event: Record<string, unknown>): boolean {
  const type = event.type;
  if (type === "response.output_text.delta" || type === "response.refusal.delta") {
    visibleDelta(ctx, event);
    return true;
  }
  if (ctx.config.providerId !== "subq") return false;
  if (type === "response.output_item.done") finishMessage(ctx, event);
  if (type === "response.content_part.done") {
    appendPart(ctx, partKey(ctx, event, event.content_index), responsePartText(event.part), false);
    return true;
  }
  if (type !== "response.output_text.done" && type !== "response.refusal.done") return false;
  appendPart(ctx, partKey(ctx, event, event.content_index), event.text ?? event.refusal, false);
  return true;
}

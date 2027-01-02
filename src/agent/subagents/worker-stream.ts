import { streamWithProvider, type StreamWithProviderOptions } from "../../llm/router.js";
import { observePromptCache } from "../../llm/prompt-cache-observation.js";
import { auditLog } from "../../store/logs.js";
import { retireRejectedReasoningReplay } from "../../llm/routing/attempt-request.js";
import { markStreamEmittedBytes } from "../../llm/stream-progress.js";
import type { ProviderStreamEvent } from "../../llm/stream-events.js";
import { SUBAGENT_LIMITS } from "../../store/subagents.js";
import type { ChatMessage, CompletionRequest, CompletionResult } from "../../types.js";
import { markSubagentRouteFailure } from "./model-chain.js";
import { prefixWarmKey, sharedPrefixWarmGate, sharedProviderPacer, type PrefixWarmHandle } from "./provider-pacer.js";
import { boundedOutput } from "./read-only-tools.js";
import type { SubagentWorkerInput } from "./types.js";
import type { ReplyActivity } from "./worker-activity.js";

const RESEARCH_STOP_GRACE_MS = 2_000;

export async function settleOperation<T>(signal: AbortSignal, operation: () => Promise<T>, deadline?: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  if (!deadline) {
    try { return await operation(); } finally { signal.throwIfAborted(); }
  }
  let rejectExpiry!: (reason: unknown) => void;
  const expiry = new Promise<never>((_resolve, reject) => { rejectExpiry = reject; });
  let grace: ReturnType<typeof setTimeout> | undefined;
  const expire = (): void => rejectExpiry(deadline.reason);
  const abort = (): void => { grace = setTimeout(() => rejectExpiry(signal.reason), RESEARCH_STOP_GRACE_MS); };
  deadline.addEventListener("abort", expire, { once: true });
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([operation(), expiry]);
  } finally {
    clearTimeout(grace);
    deadline.removeEventListener("abort", expire);
    signal.removeEventListener("abort", abort);
    signal.throwIfAborted();
  }
}

function checkResponse(value: CompletionResult, request: CompletionRequest): void {
  if (value.provider !== request.provider || value.model !== request.model) throw new Error("Incomplete report: provider route changed");
  if (["error", "content_filter"].includes(value.finishReason ?? "")) throw markSubagentRouteFailure(new Error("Incomplete report: provider response failed"));
  const attachments = JSON.stringify([value.toolCalls, value.reasoningArtifacts, value.reasoningBlock, value.responsesReplay]);
  if (Buffer.byteLength(value.text) > SUBAGENT_LIMITS.report || Buffer.byteLength(attachments) > SUBAGENT_LIMITS.report) {
    throw new Error("Incomplete report: response exceeds the transport safety limit");
  }
}

function recordWorkerCache(value: CompletionResult, history: ChatMessage[], input: SubagentWorkerInput): void {
  const cache = observePromptCache(value, history, history);
  if (!cache) return;
  const payload = input.run.role ? { ...cache, role: input.run.role, childId: input.run.id } : cache;
  void auditLog("subagent.prompt.cache", payload).catch(() => {});
  input.recordPromptCache?.(payload);
}

interface StreamHooks {
  readonly deadline: AbortSignal;
  readonly activity: ReplyActivity;
  readonly onHistoryChange: () => void;
  readonly onOutput: () => void;
  readonly waitOutTransientErrors: boolean;
}

function childStreamOptions(
  input: SubagentWorkerInput,
  history: ChatMessage[],
  hooks: StreamHooks,
  active: () => boolean,
  onEvent: (event: ProviderStreamEvent) => void,
): StreamWithProviderOptions {
  return {
    allowProviderFallback: false, adoptFallback: false,
    ...(hooks.waitOutTransientErrors ? {} : { maxRetries: 0, retryRateLimits: false }),
    onStatus: (text) => {
      if (!active()) return;
      input.emit({ kind: "notice", text: boundedOutput(text) });
      hooks.activity.onStatus(text);
    },
    onStreamEvent: (event) => {
      if (active()) onEvent(event);
    },
    onSuccessfulRequest: (snapshot) => {
      if (active() && snapshot.forceReasoningReplay === false) {
        retireRejectedReasoningReplay(history, snapshot.provider, snapshot.model);
        hooks.onHistoryChange();
      }
    },
    ...(input.recordOperationUsage ? { onOperationUsage: input.recordOperationUsage } : {}),
  };
}

export async function streamSubagentReply(
  request: CompletionRequest & { signal: AbortSignal },
  input: SubagentWorkerInput,
  history: ChatMessage[],
  reporting: boolean,
  hooks: StreamHooks,
): Promise<{ value: CompletionResult; streamedBytes: number }> {
  const { signal } = request;
  const { activity } = hooks;
  let streamedBytes = 0;
  let emittedOutput = false;
  let responseOpen = true;
  let warmth: PrefixWarmHandle | undefined;
  const active = (): boolean => !signal.aborted && responseOpen;
  const live = liveReply((event) => { if (active() || event.live === "drop") input.emit(event); }, reporting);
  const onEvent = (event: ProviderStreamEvent): void => {
    warmth?.streamed();
    if (event.type === "reasoning_delta") { emittedOutput = true; hooks.onOutput(); }
    activity.onStreamEvent(event);
  };
  try {
    const stream = () => streamWithProvider({
      ...request,
      onGenerationProgress: metrics => {
        if (active()) input.observe?.({ type: "generation-progress", metrics });
      },
    }, (text) => {
      if (!active() || !text) return;
      warmth?.streamed();
      hooks.onOutput();
      emittedOutput = true;
      streamedBytes += Buffer.byteLength(text);
      if (streamedBytes > SUBAGENT_LIMITS.report) throw new Error("Incomplete report: response exceeds the transport safety limit");
      live.push(text);
      activity.onToken(text);
    }, childStreamOptions(input, history, hooks, active, onEvent));
    warmth = await sharedPrefixWarmGate().enter(prefixWarmKey(request), signal);
    const value = await settleOperation(signal, () => input.run.role
      ? sharedProviderPacer().run(request.provider ?? input.run.provider, signal, stream, 3, () => !emittedOutput)
      : stream(), hooks.deadline);
    checkResponse(value, request);
    recordWorkerCache(value, history, input);
    activity.finish(value);
    return { value, streamedBytes };
  } catch (error) {
    live.drop();
    activity.discard();
    throw markStreamEmittedBytes(error, streamedBytes);
  } finally {
    warmth?.streamed();
    responseOpen = false;
    live.close();
  }
}

const LIVE_REPLY_INTERVAL_MS = 80;
const LIVE_REPLY_PROBE_CHARS = 24;

function liveReplyVisibility(text: string, checkpoint: boolean): "pending" | "visible" | "hidden" {
  const head = text.trimStart();
  const newline = head.indexOf("\n");
  if (newline < 0 && head.length < LIVE_REPLY_PROBE_CHARS) return "pending";
  const first = newline < 0 ? head : head.slice(0, newline);
  if (/^Status:\s*partial\b/i.test(first)) return "hidden";
  if (checkpoint) return "hidden";
  return "visible";
}

function liveReply(emit: SubagentWorkerInput["emit"], checkpoint: boolean) {
  let text = "";
  let shown = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let open = true;
  let visibility: ReturnType<typeof liveReplyVisibility> = "pending";
  const show = (): void => {
    timer = undefined;
    if (!open || text === shown) return;
    shown = text;
    emit({ kind: "assistant", text, live: "delta" });
  };
  return {
    push(delta: string) {
      if (!open || !delta || visibility === "hidden") return;
      text += delta;
      if (visibility === "pending") visibility = liveReplyVisibility(text, checkpoint);
      if (visibility === "visible") timer ??= setTimeout(show, shown ? LIVE_REPLY_INTERVAL_MS : 0);
    },
    drop() {
      if (shown) emit({ kind: "assistant", text: "", live: "drop" });
      shown = "";
    },
    close() {
      open = false;
      clearTimeout(timer);
    },
  };
}

import type { OperationLedger } from "../../llm/operation-ledger.js";
import { completeWithProvider, streamWithProvider } from "../../llm/router.js";
import { streamAlreadyEmitted } from "../../llm/stream-progress.js";
import { isEmptyCompletionError } from "../../llm/routing/error-classification.js";
import { isInvalidReasoningContentError } from "../../llm/reasoning-errors.js";
import { withoutReasoningReplay } from "../../llm/routing/attempt-request.js";
import { outputTokenAdaptedRequest } from "../../llm/routing/request-option-fallback.js";
import type { ChatMessage, CompletionRequest, CompletionResult, ProviderId, SuccessfulRequestSnapshot } from "../../types.js";
import { createThinkingStreamParser, stripThinking } from "../../ui/thinking.js";
import {
  COMPACTION_INPUT_SAFETY_TOKENS,
  compactionSummaryError,
  compactionSummaryIssue,
  isCompactionCompletionTruncated,
  looksLikeTranscriptReplay,
  normalizeCompactionSummary,
  type CompactionSummaryIssue,
} from "../compaction-summary.js";
import { RequestOverLimitError } from "../request-accounting.js";
import { isAbortError } from "../session-policy.js";
import {
  buildSummaryRequest,
  cloneTextOnlyMessage,
  CompactionOverLimitError,
  preserveCodexEffort,
  sizeSummaryRequest,
  summaryRetryRequest,
} from "./summary-request.js";

const COMPACTION_ERROR_RETRY_DELAY_MS = 1_500;
function cloneCompatibilityMessage(message: ChatMessage): ChatMessage {
  const clone = cloneTextOnlyMessage(message);
  delete clone.reasoningBlock;
  delete clone.reasoningArtifacts;
  delete clone.responsesReplay;
  return clone;
}

function errorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object" || !("status" in error)) {
    return undefined;
  }
  const status = Number((error as { status?: unknown }).status);
  return Number.isFinite(status) ? status : undefined;
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const body =
    error && typeof error === "object" && "body" in error
      ? String((error as { body?: unknown }).body ?? "")
      : "";
  return `${message}\n${body}`.trim();
}

function isRequestShapeRejection(error: unknown, signal?: AbortSignal): boolean {
  if (streamAlreadyEmitted(error) || isAbortError(error, signal)) return false;
  const status = errorStatus(error);
  if (status !== 400 && status !== 422) return false;
  const text = errorText(error);
  return !/context length|maximum context|context window|prompt too long|too many tokens|model (?:is )?not found|unknown model|content policy|safety policy|moderation|unauthori[sz]ed|api key/i.test(
    text,
  );
}

const REJECTABLE_WIRE_FIELDS = [
  "chat_template_kwargs",
  "enable_thinking",
  "reasoning_effort",
  "reasoning_budget",
  "reasoning_content",
  "parallel_tool_calls",
  "tool_choice",
  "stream_options",
  "max_completion_tokens",
  "max_tokens",
  "temperature",
  "top_p",
  "image_url",
  "images",
  "tools",
  "thinking",
  "reasoning",
] as const;

function rejectedWireField(error: unknown): string | undefined {
  const text = errorText(error)
    .toLowerCase()
    .replace(
      /\(e\.g\.\s*images? on a text-only model\)/g,
      "",
    );
  const rejection =
    "not support|unsupported|unknown|unrecognized|not allowed|does not accept|extra inputs are not permitted|invalid(?: request)?(?: argument| parameter| field| value)?";
  for (const field of REJECTABLE_WIRE_FIELDS) {
    const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (
      new RegExp(`(?:${escaped}).{0,80}(?:${rejection})`, "i").test(text) ||
      new RegExp(`(?:${rejection}).{0,80}(?:${escaped})`, "i").test(text)
    ) {
      return field;
    }
  }
  return undefined;
}

interface CompatibilityRequest {
  readonly request: CompletionRequest;
  readonly removed: readonly string[];
}

function compactionCompatibilityRequest(
  request: CompletionRequest,
): CompatibilityRequest | undefined {
  const removed: string[] = [];
  if (request.thinking !== undefined || request.forceReasoningReplay) {
    removed.push("reasoning controls");
  }
  if (
    request.tools?.length ||
    request.toolChoice !== undefined ||
    request.parallelToolCalls !== undefined
  ) {
    removed.push("tool controls");
  }
  let removedArtifacts = false;
  let removedImages = false;
  const messages = request.messages.map((message) => {
    if (message.images?.length) removedImages = true;
    if (message.reasoningBlock || message.reasoningArtifacts?.length) {
      removedArtifacts = true;
    }
    return cloneCompatibilityMessage(message);
  });
  if (removedArtifacts) removed.push("reasoning replay artifacts");
  if (removedImages) removed.push("image payloads");
  if (removed.length === 0) return undefined;

  const {
    thinking: _thinking,
    forceReasoningReplay: _forceReasoningReplay,
    tools: _tools,
    toolChoice: _toolChoice,
    parallelToolCalls: _parallelToolCalls,
    ...rest
  } = request;
  return {
    request: {
      ...rest,
      messages,
    },
    removed,
  };
}

function requestRejectionError(input: {
  readonly error: unknown;
  readonly retried: boolean;
  readonly removed?: readonly string[] | undefined;
}): Error {
  const field = rejectedWireField(input.error);
  const upstream = errorText(input.error).replace(/\s+/g, " ").trim();
  const cappedUpstream =
    upstream.length > 600 ? `${upstream.slice(0, 600)}…` : upstream;
  const retry = input.retried
    ? ` after one compatibility retry${input.removed?.length ? ` without ${input.removed.join(", ")}` : ""}`
    : "";
  const diagnosis = field
    ? `The provider identified \`${field}\` as the rejected field.`
    : "No image payload was sent, and the provider did not identify which request field was invalid; any image example in its generic message is not evidence that this request contained an image.";
  const wrapped = new Error(
    `compaction failed: the provider rejected the text-only summary request${retry}. ${diagnosis} The original context was retained.${cappedUpstream ? ` Provider response: ${cappedUpstream}` : ""}`,
    { cause: input.error },
  );
  const status = errorStatus(input.error);
  if (status !== undefined) {
    Object.defineProperty(wrapped, "status", {
      configurable: true,
      enumerable: true,
      value: status,
    });
  }
  return wrapped;
}

function isCompactionRetryableError(error: unknown, signal?: AbortSignal): boolean {
  if (streamAlreadyEmitted(error)) return false;
  if (isAbortError(error, signal)) return false;
  if (isCompactionOverLimitError(error)) return false;
  if (error instanceof RequestOverLimitError) return false;
  const status =
    error && typeof error === "object" && "status" in error
      ? Number((error as { status?: number }).status)
      : 0;
  if (status === 408 || status === 429) return true;
  if (status >= 400 && status < 500) return false;
  return true;
}

export { CompactionOverLimitError, buildCompactionReplayMessages, comparableMessage, missingHistoryTail } from "./summary-request.js";
export function isCompactionOverLimitError(
  error: unknown,
): error is CompactionOverLimitError {
  return error instanceof CompactionOverLimitError;
}

export interface CompactionSummaryExecution {
  readonly provider: ProviderId | undefined;
  readonly model: string | undefined;
  readonly systemContent: string;
  readonly prompt: string;
  readonly maxTokens: number;
  readonly signal?: AbortSignal | undefined;
  readonly sourceMessages?: readonly ChatMessage[] | undefined;
  readonly baseRequest?: SuccessfulRequestSnapshot | undefined;
  readonly requestSettings?: Omit<SuccessfulRequestSnapshot, "messages"> | undefined;
  readonly history?: readonly ChatMessage[] | undefined;
  readonly contextLimitTokens?: number | undefined;
  readonly measureRequestTokens?: ((estimatedTokens: number) => number | undefined) | undefined;
  readonly tools?: CompletionRequest["tools"] | undefined;
  readonly allowModelFallback?: boolean | undefined;
  readonly stream: boolean;
  readonly retryOnServerError?: boolean | undefined;
  readonly retryOnTruncation?: boolean | undefined;
  readonly retryOnRequestShapeRejection?: boolean | undefined;
  readonly retryDelayMs?: number | undefined;
  readonly qualityRetry?: boolean | undefined;
  readonly operation?: OperationLedger | undefined;
  readonly onToken?:
    | ((text: string, replace?: boolean) => void)
    | undefined;
  readonly onUsage?: ((completion: CompletionResult) => void) | undefined;
}

const OUTPUT_LIMIT_DESCRIPTION = "model hit the summary output limit";
const MIN_SALVAGEABLE_SUMMARY_CHARS = 600;
const MAX_SALVAGE_TRIMMED_LINES = 40;

const TRUNCATION_NOTICE =
  "\n\n(This memory was cut short by the model's summary output limit; some session details may be missing.)";

function salvageTruncatedSummary(summary: string, failure: string): string {
  if (!looksLikeTranscriptReplay(summary)) {
    const lines = summary.split("\n");
    for (let removed = 0; removed < MAX_SALVAGE_TRIMMED_LINES; removed++) {
      lines.pop();
      const candidate = lines.join("\n").trim();
      if (candidate.length < MIN_SALVAGEABLE_SUMMARY_CHARS) break;
      if (!compactionSummaryIssue(candidate)) return `${candidate}${TRUNCATION_NOTICE}`;
    }
  }
  throw compactionSummaryError(failure);
}

type SummaryCompletion = Pick<CompletionResult, "text" | "finishReason" | "toolCalls" | "usage">;

function assessSummaryDraft(completion: SummaryCompletion, maxTokens: number): {
  visible: string;
  issue: CompactionSummaryIssue | undefined;
} {
  const visible = normalizeCompactionSummary(stripThinking(completion.text).visible);
  if (completion.toolCalls?.length && !visible) {
    throw compactionSummaryError("model returned tool calls instead of a summary");
  }
  const finish = completion.finishReason?.toLowerCase();
  if (finish === "content_filter" || finish === "refusal") {
    throw compactionSummaryError("provider blocked the summary");
  }
  if (finish === "incomplete" || finish === "pause_turn") {
    return { visible, issue: { reason: "incomplete", description: "provider ended the summary before completion" } };
  }
  if (isCompactionCompletionTruncated(completion, maxTokens)) {
    return { visible, issue: { reason: "truncated", description: OUTPUT_LIMIT_DESCRIPTION } };
  }
  return { visible, issue: compactionSummaryIssue(visible) };
}

type RunSummaryAttempt = (request: CompletionRequest, replace?: boolean) => Promise<CompletionResult>;

async function initialSummaryAttempt(execution: CompactionSummaryExecution, runAttempt: RunSummaryAttempt) {
  const budget = sizeSummaryRequest(execution, buildSummaryRequest(execution));
  try {
    return { budget, completion: await runAttempt(budget.request) };
  } catch (error) {
    if (streamAlreadyEmitted(error) || isAbortError(error, execution.signal)) throw error;
    if (execution.qualityRetry !== false && isEmptyCompletionError(error)) {
      return { budget, completion: { text: "", finishReason: "stop" } };
    }
    if (!budget.expanded) throw error;
    const request = outputTokenAdaptedRequest(budget.request, error, COMPACTION_INPUT_SAFETY_TOKENS);
    if (!request) throw error;
    return {
      budget: { request, ceiling: request.maxTokens, expanded: false },
      completion: await runAttempt(request),
    };
  }
}

async function executeSummaryAttempts(
  execution: CompactionSummaryExecution,
  runAttempt: RunSummaryAttempt,
): Promise<string> {
  const { budget, completion } = await initialSummaryAttempt(execution, runAttempt);
  const first = assessSummaryDraft(completion, budget.request.maxTokens);
  if (!first.issue) return first.visible;

  const { reason, description } = first.issue;
  const canRetry = reason === "truncated" ? execution.retryOnTruncation : execution.qualityRetry;
  if (canRetry === false) throw compactionSummaryError(description);

  const retryRequest = summaryRetryRequest(execution, budget, reason);
  if (!retryRequest) return salvageTruncatedSummary(first.visible, description);
  const result = await runAttempt(retryRequest, true);
  const retry = assessSummaryDraft(result, retryRequest.maxTokens);
  if (!retry.issue) return retry.visible;
  if (retry.issue.reason === "truncated" && execution.retryOnTruncation !== false) {
    const failure = reason === "truncated" ? `${OUTPUT_LIMIT_DESCRIPTION} twice` : OUTPUT_LIMIT_DESCRIPTION;
    return salvageTruncatedSummary(retry.visible, failure);
  }
  throw compactionSummaryError(retry.issue.description);
}

async function runProviderAttempt(
  execution: CompactionSummaryExecution,
  request: CompletionRequest,
  replace: boolean,
): Promise<CompletionResult> {
  const routerOptions = {
    maxRetries: 0,
    singleDispatch: true,
    ...(execution.operation ? { operation: execution.operation } : {}),
  };
  if (!execution.stream) {
    const result = await completeWithProvider(request, routerOptions);
    execution.onUsage?.(result);
    return result;
  }
  if (replace) execution.onToken?.("", true);
  const parser = createThinkingStreamParser(
    (text) => execution.onToken?.(text),
    undefined,
    { remember: false },
  );
  const result = await streamWithProvider(
    request,
    (token) => parser.push(token),
    { onStatus: () => undefined, ...routerOptions },
  );
  parser.finish();
  execution.onUsage?.(result);
  return result;
}

async function sleepBeforeRetry(execution: CompactionSummaryExecution): Promise<void> {
  const delayMs = execution.retryDelayMs ?? COMPACTION_ERROR_RETRY_DELAY_MS;
  if (delayMs <= 0) return;
  const { signal } = execution;
  if (signal?.aborted) throw signal.reason ?? new Error("Aborted");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function runTransientAttempt(
  execution: CompactionSummaryExecution,
  request: CompletionRequest,
  replace = false,
): Promise<CompletionResult> {
  try {
    return await runProviderAttempt(execution, request, replace);
  } catch (error) {
    if (!execution.retryOnServerError || !isCompactionRetryableError(error, execution.signal)) throw error;
    await sleepBeforeRetry(execution);
    return runProviderAttempt(execution, request, replace);
  }
}

async function retryCompatibility(
  execution: CompactionSummaryExecution,
  request: CompletionRequest,
  error: unknown,
): Promise<CompletionResult> {
  if (execution.retryOnRequestShapeRejection === false || preserveCodexEffort(request)) throw error;
  if (!isRequestShapeRejection(error, execution.signal)) throw error;
  const compatibility = compactionCompatibilityRequest(request);
  if (!compatibility) throw requestRejectionError({ error, retried: false });
  try {
    return await runTransientAttempt(execution, compatibility.request);
  } catch (retryError) {
    if (!isRequestShapeRejection(retryError, execution.signal)) throw retryError;
    throw requestRejectionError({ error: retryError, retried: true, removed: compatibility.removed });
  }
}

function rejectedReplay(request: CompletionRequest, error: unknown): boolean {
  if (streamAlreadyEmitted(error) || isAbortError(error, request.signal)) return false;
  return isInvalidReasoningContentError(error) && request.messages.some(message =>
    message.responsesReplay || message.reasoningArtifacts?.length || message.reasoningBlock,
  );
}

export async function executeCompactionSummary(execution: CompactionSummaryExecution): Promise<string> {
  let reasoningReplayRejected = false;
  const runAttempt = async (request: CompletionRequest, replace = false) => {
    if (reasoningReplayRejected) request = withoutReasoningReplay(request);
    try {
      return await runTransientAttempt(execution, request, replace);
    } catch (error) {
      if (reasoningReplayRejected || !rejectedReplay(request, error)) {
        return retryCompatibility(execution, request, error);
      }
      reasoningReplayRejected = true;
      return runTransientAttempt(execution, withoutReasoningReplay(request), replace);
    }
  };
  return executeSummaryAttempts(execution, runAttempt);
}

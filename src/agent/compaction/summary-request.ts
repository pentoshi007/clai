import { clonePlain } from "../../llm/plain-clone.js";
import { effortReasoningBudgetTokens } from "../../llm/reasoning-controls.js";
import type { ChatMessage, CompletionRequest, SuccessfulRequestSnapshot } from "../../types.js";
import {
  buildCompactionRetryPrompt,
  compactionOutputCeiling,
  COMPACTION_INPUT_SAFETY_TOKENS,
  type CompactionRetryReason,
} from "../compaction-summary.js";
import { accountAssembledRequest } from "../request-accounting.js";
import { projectToolHistory } from "../tool-history.js";
import type { CompactionSummaryExecution } from "./summary-execution.js";

const RETRY_SYSTEM_SUFFIX =
  "\nReturn only a complete continuation-memory summary. Do not include analysis, reasoning, or <think> tags.";
const COMPACTION_THINKING = { enabled: false, effort: "low" as const };
const MAX_VISIBLE_SUMMARY_TOKENS = 65_536;
const INPUT_TOKENS_PER_SUMMARY_TOKEN = 12;

export class CompactionOverLimitError extends Error {
  constructor(
    message: string,
    readonly requestTokens: number,
    readonly effectiveSafeTokens: number | undefined,
  ) {
    super(message);
    this.name = "CompactionOverLimitError";
  }
}

export function cloneTextOnlyMessage(message: ChatMessage): ChatMessage {
  const { images: _images, ...textOnly } = message;
  return clonePlain(textOnly);
}

export function comparableMessage(message: ChatMessage): string {
  const {
    images: _images,
    reasoningBlock: _reasoningBlock,
    reasoningArtifacts: _reasoningArtifacts,
    responsesReplay: _responsesReplay,
    compaction: _compaction,
    ...rest
  } = message;
  return JSON.stringify(rest);
}

export function missingHistoryTail(
  requestMessages: readonly ChatMessage[],
  history: readonly ChatMessage[],
  textOnly = true,
): ChatMessage[] {
  let requestIndex = 0;
  let matchedHistory = 0;
  while (matchedHistory < history.length) {
    const expected = comparableMessage(history[matchedHistory]!);
    let found = -1;
    for (let index = requestIndex; index < requestMessages.length; index += 1) {
      if (comparableMessage(requestMessages[index]!) === expected) {
        found = index;
        break;
      }
    }
    if (found < 0) break;
    requestIndex = found + 1;
    matchedHistory += 1;
  }
  return history.slice(matchedHistory).map(textOnly ? cloneTextOnlyMessage : clonePlain);
}

export function buildCompactionReplayMessages(
  baseRequest: SuccessfulRequestSnapshot,
  history: readonly ChatMessage[],
  userPrompt: string,
): ChatMessage[] {
  return [
    ...baseRequest.messages.map(clonePlain),
    ...missingHistoryTail(baseRequest.messages, history, false),
    { role: "user", content: userPrompt },
  ];
}

function summaryMessages(execution: CompactionSummaryExecution, prompt: string, retry: boolean): ChatMessage[] {
  const { baseRequest, sourceMessages, requestSettings, history } = execution;
  if (baseRequest) return buildCompactionReplayMessages(baseRequest, history ?? [], prompt);
  const system = execution.systemContent + (retry ? RETRY_SYSTEM_SUFFIX : "");
  const clone = requestSettings ? clonePlain : cloneTextOnlyMessage;
  const prefix = sourceMessages?.length ? sourceMessages.map(clone) : [{ role: "system" as const, content: system }];
  return [...prefix, { role: "user", content: prompt }];
}

function summaryControls(execution: CompactionSummaryExecution) {
  const settings = execution.baseRequest ?? execution.requestSettings;
  if (!settings) {
    return {
      temperature: 0.1,
      thinking: COMPACTION_THINKING,
      ...(execution.allowModelFallback ? { allowModelFallback: true } : {}),
      ...(execution.tools?.length ? { tools: execution.tools.map(clonePlain), toolChoice: "none" as const } : {}),
    };
  }
  const { temperature, thinking, forceReasoningReplay, tools, toolChoice, parallelToolCalls } = settings;
  return {
    temperature,
    thinking: clonePlain(thinking),
    forceReasoningReplay,
    tools: tools?.map(clonePlain),
    toolChoice: clonePlain(toolChoice),
    parallelToolCalls,
  };
}

export function buildSummaryRequest(execution: CompactionSummaryExecution): CompletionRequest {
  const { baseRequest, requestSettings, prompt, signal } = execution;
  if (baseRequest && (projectToolHistory(baseRequest.messages).changed ||
    baseRequest.messages.some(message => message.content.includes("[context-note]")))) {
    throw new Error("compaction failed: captured request contains legacy or oversized completed tool history");
  }
  const settings = baseRequest ?? requestSettings;
  return {
    provider: settings?.provider ?? execution.provider,
    model: settings?.model ?? execution.model,
    purpose: "compaction",
    messages: summaryMessages(execution, prompt, false),
    ...summaryControls(execution),
    ...(signal ? { signal } : {}),
  };
}

function outputCapacity(execution: CompactionSummaryExecution, request: CompletionRequest) {
  const { provider, model, messages, tools, toolChoice, parallelToolCalls, thinking } = request;
  if (!provider || !model) return { inputTokens: 0, ceiling: Infinity };
  const modelLimit = compactionOutputCeiling(provider, model);
  const reserve = Math.min(execution.maxTokens, modelLimit);
  const { accounting } = accountAssembledRequest({
    provider, model, messages, tools, toolChoice, parallelToolCalls,
    stream: execution.stream,
    reasoning: thinking,
    contextLimitTokens: execution.contextLimitTokens,
    reservedOutputTokens: reserve,
    safetyMarginTokens: COMPACTION_INPUT_SAFETY_TOKENS,
  });
  const { requestTokens, limit } = accounting;
  if (accounting.overLimit) {
    throw new CompactionOverLimitError(
      `compaction failed: summary request exceeds the context limit: needs about ${requestTokens.toLocaleString()} input tokens but only ${limit.effectiveSafeTokens?.toLocaleString()} fit after reserving summary output — original context retained`,
      requestTokens,
      limit.effectiveSafeTokens,
    );
  }
  const measured = execution.measureRequestTokens?.(requestTokens) ?? requestTokens;
  const inputTokens = Math.max(requestTokens, measured);
  const spare = Math.max(0, (limit.effectiveSafeTokens ?? Infinity) - inputTokens);
  return { inputTokens, ceiling: Math.min(modelLimit, reserve + spare) };
}

export function sizeSummaryRequest(execution: CompactionSummaryExecution, request: CompletionRequest) {
  const { inputTokens, ceiling } = outputCapacity(execution, request);
  const scaled = Math.min(MAX_VISIBLE_SUMMARY_TOKENS, Math.ceil(inputTokens / INPUT_TOKENS_PER_SUMMARY_TOKEN));
  const reasoning = request.thinking?.enabled ? effortReasoningBudgetTokens(request.thinking.effort) : 0;
  const desired = Math.max(execution.maxTokens, scaled) + reasoning;
  const maxTokens = Math.min(ceiling, desired);
  return { request: { ...request, maxTokens }, ceiling, expanded: maxTokens > execution.maxTokens + reasoning };
}

export function preserveCodexEffort(request: CompletionRequest): boolean {
  return request.provider === "codex" && request.thinking?.enabled === true;
}

export function summaryRetryRequest(
  execution: CompactionSummaryExecution,
  first: ReturnType<typeof sizeSummaryRequest>,
  reason: CompactionRetryReason,
): (CompletionRequest & { maxTokens: number }) | undefined {
  const { request, ceiling } = first;
  const canLowerReasoning = request.thinking?.enabled && !preserveCodexEffort(request);
  if (reason === "truncated") {
    const maxTokens = Math.min(ceiling, request.maxTokens + execution.maxTokens);
    if (maxTokens > request.maxTokens) return { ...request, maxTokens };
    return canLowerReasoning ? { ...request, thinking: COMPACTION_THINKING } : undefined;
  }
  const prompt = buildCompactionRetryPrompt(execution.prompt, reason);
  const retry = {
    ...request,
    messages: summaryMessages(execution, prompt, true),
    temperature: 0,
    ...(canLowerReasoning && reason === "reasoning-only" ? { thinking: COMPACTION_THINKING } : {}),
  };
  const capacity = outputCapacity(execution, retry);
  return { ...retry, maxTokens: Math.min(capacity.ceiling, request.maxTokens) };
}

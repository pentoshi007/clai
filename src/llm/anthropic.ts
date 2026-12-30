import { applyAnthropicSearch, supportsMcpSearch } from "./mcp-search.js";
import { createHash } from "node:crypto";
import type {
  CompletionRequest,
  CompletionResult,
  ReasoningPreference,
} from "../types.js";
import {
  defaultModels,
  type LlmProvider,
  type ProviderAuth,
} from "./provider.js";
import {
  ProviderError,
  createSseFrameAssembler,
  imageCapableMessages,
  ingestModelCatalogEntries,
  readJson,
  readStreamLines,
  streamIdleBudgets,
} from "./http.js";
import {
  anthropicToolBodyFields,
  createAnthropicToolStreamState,
  finalizeAnthropicToolStream,
  handleAnthropicStreamEvent,
  parseAnthropicToolUseBlocks,
  toAnthropicToolMessages,
} from "./adapters/anthropic-tools.js";
import {
  mergeAnthropicStreamUsage,
  parseAnthropicUsage,
  withReasoningObservation,
} from "./token-usage.js";
import { generationFetch, observeStreamUsage } from "./operation-usage.js";
import { fetchAnthropicModelEntries } from "./wire/anthropic-model-catalog.js";
import { firstSystemPrompt, markSystemTurn } from "./system-messages.js";
import { resolveSampling } from "./sampling.js";
import {
  emitStreamReasoningArtifacts,
  emitStreamReasoningDelta,
} from "./stream-events.js";
import { ANTHROPIC_STREAM_TERMINAL, requireTerminalProof } from "./stream-terminal.js";
import type { TokenUsage } from "../types.js";
import {
  createReasoningArtifactProvenance,
  createSignedThinkingArtifacts,
} from "./reasoning-artifacts.js";
import { compileRequestPlan, type RequestPlanV1 } from "./request-plan.js";
import type { AnthropicThinkingBlock } from "./adapters/anthropic-tools.js";
import { modelListCache } from "./model-list-cache.js";

const baseUrl = "https://api.anthropic.com/v1";
const anthropicVersion = "2023-06-01";

function anthropicReasoningArtifacts(
  provider: "anthropic" | import("../types.js").ProviderId,
  model: string,
  blocks: readonly AnthropicThinkingBlock[],
  endpoint: string,
) {
  const artifacts = createSignedThinkingArtifacts({
    blocks,
    provenance: createReasoningArtifactProvenance({
      provider,
      model,
      dialect: "anthropic-messages",
      endpoint,
    }),
  });
  return artifacts.length ? artifacts : undefined;
}

function anthropicThinkingBudget(
  reasoning: ReasoningPreference | undefined,
): number | undefined {
  if (!reasoning?.enabled) return undefined;
  switch (reasoning.effort) {
    case "low":
      return 1_024;
    case "high":
    case "xhigh":
    case "max":
      return 8_192;
    default:
      return 4_096;
  }
}

function requiresAdaptiveThinking(model: string): boolean {
  return /claude-(?:opus|sonnet|haiku)-(?:4-[7-9]|4-\d\d|5(?:-|$))/i.test(model);
}

export function anthropicThinkingField(
  reasoning: ReasoningPreference | undefined,
  model: string,
): Record<string, unknown> | undefined {
  if (!reasoning?.enabled) return undefined;
  if (requiresAdaptiveThinking(model)) {
    return { type: "adaptive", effort: reasoning.effort ?? "medium" };
  }
  const budget = anthropicThinkingBudget(reasoning);
  if (budget === undefined) return undefined;
  return { type: "enabled", budget_tokens: budget };
}

export function anthropicMaxTokens(
  requested: number | undefined,
  thinking: Record<string, unknown> | undefined,
): number {
  const budget =
    typeof thinking?.budget_tokens === "number" ? thinking.budget_tokens : 0;
  return Math.max(requested ?? 8_192, budget + 1_024);
}

const CACHE_BREAKPOINT_MIN_CHARS = 4_000;

export function anthropicSystemBlocks(
  system: string | undefined,
  cacheTtl?: "1h" | undefined,
): string | Array<Record<string, unknown>> | undefined {
  if (!system) return undefined;
  if (system.length < CACHE_BREAKPOINT_MIN_CHARS) {
    return system;
  }
  const cacheControl = {
    type: "ephemeral",
    ...(cacheTtl ? { ttl: cacheTtl } : {}),
  } as const;
  return [
    {
      type: "text",
      text: system,
      cache_control: cacheControl,
    },
  ];
}

function anthropicConversation(plan: RequestPlanV1, request: CompletionRequest) {
  const { provider, model } = plan.route;
  const timeline = imageCapableMessages(provider, model, [...plan.timeline.messages]);
  const boundary = request.replayPrefixLength ?? timeline.length;
  const replay = { target: plan.replay.target, observe: request.onReasoningArtifactReplayDecision };
  const prefix = boundary === timeline.length ? timeline : timeline.slice(0, boundary);
  const messages = toAnthropicToolMessages(prefix, { ...replay, cacheConversation: true, cacheTtl: "1h" });
  const cachedMessages = messages.length;
  if (boundary < timeline.length) {
    const suffix = timeline.slice(boundary).map(message => message.role === "system"
      ? { role: "user" as const, content: markSystemTurn(message.content) }
      : message);
    messages.push(...toAnthropicToolMessages(suffix, replay));
  }
  const deferred = supportsMcpSearch(provider, model)
    ? applyAnthropicSearch(messages, plan.tools.definitions, cachedMessages)
    : undefined;
  return { messages, deferred };
}

export function buildAnthropicBody(
  request: CompletionRequest,
  stream: boolean,
  endpoint = baseUrl,
): string {
  const model = request.model ?? defaultModels.anthropic;
  const provider = request.provider ?? "anthropic";
  const plan = compileRequestPlan({
    provider,
    model,
    messages: request.messages,
    stream,
    endpoint,
    reasoning: request.thinking,
    tools: request.tools,
    toolChoice: request.toolChoice,
    temperature: request.temperature,
    maxTokens: request.maxTokens,
  });
  const system = anthropicSystemBlocks(firstSystemPrompt(request.messages), "1h");
  const { messages, deferred } = anthropicConversation(plan, request);
  const thinking = anthropicThinkingField(plan.controls.reasoning, model);
  return JSON.stringify({
    model,
    system,
    messages,
    max_tokens: anthropicMaxTokens(plan.controls.requestedMaxTokens, thinking),
    ...(thinking
      ? {}
      : {
          temperature: resolveSampling({
            provider: "anthropic",
            model,
            reasoningEnabled: Boolean(plan.controls.reasoning?.enabled),
            requestedTemperature: plan.controls.temperature,
          }).temperature,
        }),
    ...(stream ? { stream: true } : {}),
    ...(thinking ? { thinking } : {}),
    ...anthropicToolBodyFields({
      tools: [...plan.tools.definitions],
      deferred,
      toolChoice: plan.tools.choice,
    }),
  });
}

const modelCache = modelListCache("anthropic");

export function resetAnthropicModelCatalogCache(): void {
  modelCache.clear();
}

export const anthropicProvider: LlmProvider = {
  id: "anthropic",
  displayName: "Anthropic",
  defaultModel: defaultModels.anthropic,
  envVar: "ANTHROPIC_API_KEY",
  validateKey: (key: string) => /^sk-ant-[A-Za-z0-9_-]{12,}$/.test(key),
  async listModels(auth: ProviderAuth): Promise<string[]> {
    if (!auth.apiKey) throw new Error("Anthropic API key is required");
    const endpoint = (auth.baseUrl ?? baseUrl).replace(/\/+$/, "");
    const cacheKey = createHash("sha256")
      .update(`${endpoint}\0${auth.apiKey}`)
      .digest("hex");
    const cached = modelCache.fresh(cacheKey);
    if (cached) return cached;
    const entries = await fetchAnthropicModelEntries(endpoint, {
      "x-api-key": auth.apiKey,
      "anthropic-version": anthropicVersion,
    });
    const models = ingestModelCatalogEntries("anthropic", entries);
    modelCache.store(models, cacheKey);
    return models;
  },
  async ping(auth: ProviderAuth): Promise<void> {
    if (!auth.apiKey) throw new Error("Anthropic API key is required");
    const response = await fetch(`${baseUrl}/models`, {
      headers: {
        "x-api-key": auth.apiKey,
        "anthropic-version": anthropicVersion,
      },
    });
    await readJson<unknown>(response);
  },
  async complete(
    request: CompletionRequest,
    auth: ProviderAuth,
  ): Promise<CompletionResult> {
    if (!auth.apiKey) throw new Error("Anthropic API key is required");
    return executeAnthropicComplete(request, auth);
  },
  async stream(
    request: CompletionRequest,
    auth: ProviderAuth,
    onToken: (token: string) => void,
  ): Promise<CompletionResult> {
    if (!auth.apiKey) throw new Error("Anthropic API key is required");
    return executeAnthropicStream(request, auth, onToken);
  },
};

export interface AnthropicExecutionOptions {
  readonly redirect?: RequestRedirect | undefined;
  readonly bodyBuilder?:
    | ((request: CompletionRequest, stream: boolean, endpoint: string) => string)
    | undefined;
  readonly forwardSessionAffinity?: boolean | undefined;
}

export async function executeAnthropicComplete(
  request: CompletionRequest,
  auth: ProviderAuth,
  customHeaders?: Record<string, string>,
  options?: AnthropicExecutionOptions,
): Promise<CompletionResult> {
  const model = request.model ?? defaultModels.anthropic;
  const endpoint = auth.baseUrl ?? baseUrl;
  const provider = request.provider ?? "anthropic";
  const headers = customHeaders ?? {
    "content-type": "application/json",
    ...(auth.apiKey ? { "x-api-key": auth.apiKey } : {}),
    "anthropic-version": anthropicVersion,
  };
  const response = await generationFetch(
    `${endpoint}/messages`,
    {
      method: "POST",
      signal: request.signal ?? null,
      ...(options?.redirect ? { redirect: options.redirect } : {}),
      headers,
      body: (options?.bodyBuilder ?? buildAnthropicBody)(request, false, endpoint),
    },
    options?.forwardSessionAffinity ?? true,
  );
  const data = await readJson<{
    content?: Array<{
      type: string;
      text?: string;
      thinking?: string;
      id?: string;
      name?: string;
      input?: unknown;
    }>;
    stop_reason?: string;
    usage?: unknown;
  }>(response);
  const parsed = parseAnthropicToolUseBlocks(data.content);
  if (!parsed.text && parsed.toolCalls.length === 0) {
    throw new Error(`${request.provider ?? "Anthropic"} returned no completion text`);
  }
  const reasoningBlock =
    parsed.thinkingSignature && parsed.thinkingText
      ? { text: parsed.thinkingText, signature: parsed.thinkingSignature }
      : undefined;
  const reasoningArtifacts = anthropicReasoningArtifacts(
    provider,
    model,
    parsed.thinkingBlocks,
    endpoint,
  );
  const usage = withReasoningObservation(
    parseAnthropicUsage(data.usage),
    Boolean(parsed.thinkingText.trim()),
  );
  return {
    text: parsed.text,
    provider,
    model,
    api: "anthropic-messages",
    ...(parsed.toolCalls.length ? { toolCalls: parsed.toolCalls } : {}),
    ...(reasoningBlock ? { reasoningBlock } : {}),
    ...(reasoningArtifacts ? { reasoningArtifacts } : {}),
    ...(data.stop_reason
      ? {
          finishReason:
            data.stop_reason === "tool_use" ? "tool_calls" : data.stop_reason,
        }
      : parsed.toolCalls.length
        ? { finishReason: "tool_calls" }
        : {}),
    ...(usage ? { usage } : {}),
  };
}

export async function executeAnthropicStream(
  request: CompletionRequest,
  auth: ProviderAuth,
  onToken: (token: string) => void,
  customHeaders?: Record<string, string>,
  options?: AnthropicExecutionOptions,
): Promise<CompletionResult> {
  const model = request.model ?? defaultModels.anthropic;
  const endpoint = auth.baseUrl ?? baseUrl;
  const provider = request.provider ?? "anthropic";
  const headers = customHeaders ?? {
    "content-type": "application/json",
    ...(auth.apiKey ? { "x-api-key": auth.apiKey } : {}),
    "anthropic-version": anthropicVersion,
  };
  const response = await generationFetch(
    `${endpoint}/messages`,
    {
      method: "POST",
      signal: request.signal ?? null,
      ...(options?.redirect ? { redirect: options.redirect } : {}),
      headers,
      body: (options?.bodyBuilder ?? buildAnthropicBody)(request, true, endpoint),
    },
    options?.forwardSessionAffinity ?? true,
  );
    if (!response.ok) {
      await readJson<unknown>(response);
    }
    if (!response.body) {
      throw new Error("Anthropic returned no stream body");
    }
    let full = "";
    const streamState = createAnthropicToolStreamState();
    let stopReason: string | undefined;
    let sawMessageStop = false;
    let streamUsage: TokenUsage | undefined;

    const sseFrames = createSseFrameAssembler();
    let outputProgress = 0;
    const toolArgumentBytes = new Map<number, number>();
    for await (const line of readStreamLines(response, {
      signal: request.signal,
      ...streamIdleBudgets(Boolean(request.thinking?.enabled)),
      outputProgress: () => outputProgress,
    })) {
      const payload = sseFrames.pushLine(line);
      if (payload === undefined) continue;
      if (payload === "[DONE]") break;
      try {
        const parsed = JSON.parse(payload) as {
          type?: string;
          index?: number;
          error?: { message?: string; type?: string };
          usage?: unknown;
          message?: { usage?: unknown };
          content_block?: {
            type?: string;
            id?: string;
            name?: string;
            text?: string;
            thinking?: string;
            signature?: string;
          };
          delta?: {
            type?: string;
            text?: string;
            thinking?: string;
            signature?: string;
            partial_json?: string;
            stop_reason?: string;
          };
        };
        if (parsed.type === "error") {
          throw new ProviderError(
            `Anthropic stream error: ${parsed.error?.message ?? parsed.error?.type ?? "unknown"}`,
            undefined,
            payload.slice(0, 500),
          );
        }
        if (parsed.type === "message_stop") sawMessageStop = true;
        if (parsed.type === "message_start" && parsed.message?.usage) {
          streamUsage = parseAnthropicUsage(parsed.message.usage) ?? streamUsage;
          observeStreamUsage(streamUsage);
        }
        if (parsed.type === "message_delta") {
          if (parsed.delta?.stop_reason) {
            stopReason = parsed.delta.stop_reason;
          }
          if (parsed.usage) {
            const out = parseAnthropicUsage(parsed.usage);
            if (out) {
              streamUsage = mergeAnthropicStreamUsage(streamUsage, out, parsed.usage);
              observeStreamUsage(streamUsage);
            }
          }
        }
        if (
          parsed.type === "content_block_start" ||
          parsed.type === "content_block_delta"
        ) {
          const deltas = handleAnthropicStreamEvent(streamState, parsed);
          if (deltas.thinkingDelta) {
            outputProgress += deltas.thinkingDelta.length;
            emitStreamReasoningDelta(request.onStreamEvent, deltas.thinkingDelta);
          }
          if (deltas.textDelta) {
            full += deltas.textDelta;
            outputProgress += deltas.textDelta.length;
            onToken(deltas.textDelta);
          }
          if (deltas.toolCallDelta) {
            const { index, argumentsBytes } = deltas.toolCallDelta;
            const seen = toolArgumentBytes.get(index) ?? 0;
            const next = Math.max(seen, argumentsBytes ?? seen + 1);
            if (next > seen) {
              toolArgumentBytes.set(index, next);
              outputProgress += next - seen;
            }
          }
          if (deltas.toolCallDelta && request.onToolCallDelta) {
            const d = deltas.toolCallDelta;
            request.onToolCallDelta({
              index: d.index,
              ...(d.id !== undefined ? { id: d.id } : {}),
              ...(d.name !== undefined ? { name: d.name } : {}),
              ...(d.argumentsBytes !== undefined
                ? { argumentsBytes: d.argumentsBytes }
                : {}),
            });
          }
        }
      } catch (frameError) {
        if (!(frameError instanceof SyntaxError)) throw frameError;
      }
    }
    const finalized = finalizeAnthropicToolStream(streamState);
    let anthropicToolArgumentBytes = 0;
    for (const value of toolArgumentBytes.values()) {
      anthropicToolArgumentBytes += value;
    }
    requireTerminalProof({
      provider: "Anthropic",
      policy: ANTHROPIC_STREAM_TERMINAL,
      signal: sawMessageStop ? "message-stop" : undefined,
      answerBytes: full.length,
      reasoningBytes: finalized.thinkingText.length,
      toolArgumentBytes: anthropicToolArgumentBytes,
    });
    const reasoningArtifacts = anthropicReasoningArtifacts(
      provider,
      model,
      finalized.thinkingBlocks,
      endpoint,
    );
    emitStreamReasoningArtifacts(request.onStreamEvent, reasoningArtifacts);
    if (
      !full.trim() &&
      !finalized.thinkingText &&
      finalized.toolCalls.length === 0
    ) {
      throw new Error("Anthropic returned no completion text");
    }
    const usage = withReasoningObservation(
      streamUsage,
      Boolean(finalized.thinkingText.trim()),
    );
    return {
      text: full,
      provider,
      model,
      api: "anthropic-messages",
      ...(finalized.toolCalls.length
        ? { toolCalls: finalized.toolCalls }
        : {}),
      ...(finalized.thinkingSignature && finalized.thinkingText
        ? {
            reasoningBlock: {
              text: finalized.thinkingText,
              signature: finalized.thinkingSignature,
            },
          }
        : {}),
      ...(reasoningArtifacts ? { reasoningArtifacts } : {}),
      ...(stopReason
        ? {
            finishReason:
              stopReason === "tool_use" ? "tool_calls" : stopReason,
          }
        : finalized.toolCalls.length
          ? { finishReason: "tool_calls" }
          : {}),
      ...(usage ? { usage } : {}),
    };
}

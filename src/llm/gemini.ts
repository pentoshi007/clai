import type {
  ChatMessage,
  CompletionRequest,
  CompletionResult,
  ProviderId,
  ReasoningEffort,
  ReasoningPreference,
  TokenUsage,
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
import { generationFetch, observeStreamUsage } from "./operation-usage.js";
import {
  geminiToolBodyFields,
  parseGeminiFunctionCalls,
  toGeminiToolContents,
  type GeminiReasoningPart,
} from "./adapters/gemini-tools.js";
import { fromWireName } from "./tool-protocol.js";
import {
  parseGeminiUsage,
  withReasoningObservation,
} from "./token-usage.js";
import {
  emitStreamReasoningArtifacts,
  emitStreamReasoningDelta,
} from "./stream-events.js";
import { GEMINI_STREAM_TERMINAL, requireTerminalProof } from "./stream-terminal.js";
import { firstSystemPrompt } from "./system-messages.js";
import {
  createReasoningArtifact,
  createReasoningArtifactProvenance,
} from "./reasoning-artifacts.js";
import { compileRequestPlan, type RequestPlanV1 } from "./request-plan.js";
import { displayReasoningEfforts, modelCatalogFacts } from "./capabilities.js";
import { nearestAcceptedEffort } from "./reasoning-controls.js";
import {
  GEMINI_UNSIGNED_TOOL_CALL_SIGNATURE,
  geminiThinkingSpec,
  type GeminiThinkingSpec,
} from "./gemini-thinking.js";

const GEMINI_API_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

function geminiReasoningArtifacts(
  provider: ProviderId,
  model: string,
  parts: readonly GeminiReasoningPart[],
  endpoint: string,
) {
  const provenance = createReasoningArtifactProvenance({
    provider,
    model,
    dialect: "gemini-generate-content",
    endpoint,
  });
  const artifacts = parts.map((part) => {
    const boundToTool = part.toolCallIndex !== undefined;
    return createReasoningArtifact({
      kind: part.kind === "thought" ? "plaintext" : "thought-signature",
      raw: part.raw,
      ...(part.displaySummary ? { displaySummary: part.displaySummary } : {}),
      provenance,
      replay: boundToTool
        ? { scope: "tool-turn", persistence: "tool-turn" }
        : { scope: "none", persistence: "never" },
      position: {
        sequence: part.sequence,
        placement: boundToTool
          ? part.kind === "thought-signature"
            ? "on-tool-call"
            : "before-tool-call"
          : "assistant",
        ...(boundToTool ? { toolCallIndex: part.toolCallIndex } : {}),
      },
    });
  });
  return artifacts.length ? artifacts : undefined;
}

type GeminiPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } };

function geminiContents(
  messages: ChatMessage[],
  model: string,
  observe: CompletionRequest["onReasoningArtifactReplayDecision"],
  target: RequestPlanV1["replay"]["target"],
  provider: ProviderId,
): Array<{ role: "user" | "model"; parts: GeminiPart[] }> {
  return toGeminiToolContents(
    messages,
    {
      target,
      observe,
    },
    geminiModelThinkingSpec(model, provider).requiresToolCallSignatures
      ? { unsignedToolCallSignature: GEMINI_UNSIGNED_TOOL_CALL_SIGNATURE }
      : undefined,
  ) as Array<{
    role: "user" | "model";
    parts: GeminiPart[];
  }>;
}

function systemInstruction(
  messages: ChatMessage[],
): { parts: Array<{ text: string }> } | undefined {
  const parts = [firstSystemPrompt(messages)]
    .filter((text): text is string => Boolean(text))
    .map((text) => ({ text }));
  return parts.length > 0 ? { parts } : undefined;
}

const GEMINI_THINKING_BUDGETS: Partial<Record<ReasoningEffort, number>> = {
  low: 1_024,
  medium: 4_096,
  high: 16_384,
};

function geminiAcceptedEfforts(
  model: string,
  spec: GeminiThinkingSpec,
  provider: ProviderId,
): readonly string[] {
  const known = displayReasoningEfforts(provider, model);
  return known?.length ? known : spec.efforts;
}

function geminiThinkingConfig(
  reasoning: ReasoningPreference | undefined,
  model: string,
  provider: ProviderId,
): Record<string, unknown> | undefined {
  if (!reasoning) return undefined;
  const spec = geminiModelThinkingSpec(model, provider);
  if (spec.control === "none") return undefined;
  const efforts = geminiAcceptedEfforts(model, spec, provider);
  const enabled = reasoning.enabled && reasoning.effort !== "none";
  if (spec.control === "level") {
    const thinkingLevel = nearestAcceptedEffort(
      enabled ? reasoning.effort ?? "medium" : "none",
      efforts,
    );
    if (!thinkingLevel) return undefined;
    return { thinkingLevel, ...(enabled ? { includeThoughts: true } : {}) };
  }
  if (!enabled) return spec.canDisable ? { thinkingBudget: 0 } : undefined;
  const level = nearestAcceptedEffort(
    reasoning.effort ?? "medium",
    efforts,
  ) as ReasoningEffort | undefined;
  return {
    thinkingBudget:
      GEMINI_THINKING_BUDGETS[level ?? "medium"] ?? GEMINI_THINKING_BUDGETS.medium,
    includeThoughts: true,
  };
}

function geminiModelThinkingSpec(
  model: string,
  provider: ProviderId = "gemini",
): GeminiThinkingSpec {
  return geminiThinkingSpec(
    model,
    modelCatalogFacts(provider, model)?.reasoning?.supported,
  );
}

/**
 * Gemini's default thresholds are `BLOCK_MEDIUM_AND_ABOVE`, which blocks a
 * meaningful share of legitimate sysadmin/pentest turns (exploit discussion,
 * credential handling, payload text). Blocked turns surfaced only as a generic
 * empty completion. Ask for the least restrictive thresholds the account allows
 * and name the cause when a block happens anyway.
 */
const GEMINI_SAFETY_SETTINGS = [
  "HARM_CATEGORY_HARASSMENT",
  "HARM_CATEGORY_HATE_SPEECH",
  "HARM_CATEGORY_SEXUALLY_EXPLICIT",
  "HARM_CATEGORY_DANGEROUS_CONTENT",
].map((category) => ({ category, threshold: "BLOCK_ONLY_HIGH" }));

const GEMINI_BLOCKING_FINISH_REASONS = new Set([
  "SAFETY",
  "RECITATION",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
]);

export function assertGeminiFinishReasonAllowed(
  finishReason: string | undefined,
  displayName = "Gemini",
): void {
  if (!finishReason) return;
  if (!GEMINI_BLOCKING_FINISH_REASONS.has(finishReason.toUpperCase())) return;
  throw new ProviderError(
    `${displayName} blocked the response (finishReason=${finishReason}). Try another provider with /provider, or rephrase the request.`,
  );
}

export function clampGeminiThinkingBudget(
  thinkingConfig: Record<string, unknown> | undefined,
  maxOutputTokens: number,
): Record<string, unknown> | undefined {
  if (!thinkingConfig) return thinkingConfig;
  const budget = thinkingConfig.thinkingBudget;
  if (typeof budget !== "number" || budget <= 0) return thinkingConfig;
  const allowed = Math.max(1, Math.floor(maxOutputTokens / 2));
  if (budget <= allowed) return thinkingConfig;
  return { ...thinkingConfig, thinkingBudget: allowed };
}

export interface GeminiBodyOptions {
  readonly provider?: ProviderId | undefined;
  readonly endpoint?: string | undefined;
  readonly thinkingConfig?:
    | ((
        reasoning: ReasoningPreference | undefined,
        model: string,
        maxOutputTokens: number,
      ) => Record<string, unknown> | undefined)
    | undefined;
}

export function geminiBody(
  request: CompletionRequest,
  stream = false,
  options: GeminiBodyOptions = {},
): string {
  const provider = options.provider ?? "gemini";
  const endpoint = options.endpoint ?? GEMINI_API_BASE_URL;
  const model = request.model ?? defaultModels[provider];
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
  const defaultMaxTokens = plan.controls.reasoning?.enabled ? 8_192 : 4_096;
  const maxOutputTokens = plan.controls.requestedMaxTokens ?? defaultMaxTokens;
  const thinkingConfig = clampGeminiThinkingBudget(
    options.thinkingConfig
      ? options.thinkingConfig(plan.controls.reasoning, model, maxOutputTokens)
      : geminiThinkingConfig(plan.controls.reasoning, model, provider),
    maxOutputTokens,
  );
  const body: Record<string, unknown> = {
    contents: geminiContents(
      imageCapableMessages(provider, model, [...plan.timeline.messages]),
      model,
      request.onReasoningArtifactReplayDecision,
      plan.replay.target,
      provider,
    ),
    generationConfig: {
      temperature: plan.controls.temperature,
      ...(plan.controls.topP !== undefined ? { topP: plan.controls.topP } : {}),
      maxOutputTokens,
      ...(thinkingConfig !== undefined
        ? { thinkingConfig }
        : {}),
    },
    safetySettings: GEMINI_SAFETY_SETTINGS,
    ...geminiToolBodyFields({
      tools: plan.tools.definitions.length
        ? [...plan.tools.definitions]
        : undefined,
      toolChoice: plan.tools.choice,
    }),
  };
  const sys = systemInstruction([...plan.timeline.messages]);
  if (sys) body.systemInstruction = sys;
  return JSON.stringify(body);
}

export const geminiProvider: LlmProvider = {
  id: "gemini",
  displayName: "Google Gemini",
  defaultModel: defaultModels.gemini,
  envVar: "GEMINI_API_KEY",
  validateKey: (key: string) =>
    /^AIza[0-9A-Za-z_-]{12,}$/.test(key) ||
    /^AQ\.[A-Za-z0-9_-]{20,}$/.test(key),
  async listModels(auth: ProviderAuth): Promise<string[]> {
    if (!auth.apiKey) throw new Error("Gemini API key is required");
    const entries: Array<Record<string, unknown>> = [];
    const seenPageTokens = new Set<string>();
    let pageToken: string | undefined;
    for (let page = 0; page < 100; page += 1) {
      const url = new URL("https://generativelanguage.googleapis.com/v1beta/models");
      url.searchParams.set("key", auth.apiKey);
      if (pageToken) url.searchParams.set("pageToken", pageToken);
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`Failed to list Gemini models: HTTP ${response.status}`);
      }
      const data = await readJson<{
        models?: Array<{
          name?: string;
          supportedGenerationMethods?: string[];
          thinking?: boolean;
          [field: string]: unknown;
        }>;
        nextPageToken?: string;
      }>(response);
      for (const model of data.models ?? []) {
        if (!model.name || !model.supportedGenerationMethods?.includes("generateContent")) continue;
        const id = model.name.replace(/^models\//, "");
        entries.push({
          ...model,
          id,
          ...(typeof model.thinking === "boolean"
            ? {
                reasoning: {
                  supported: model.thinking,
                  supported_efforts: [...geminiThinkingSpec(id, model.thinking).efforts],
                },
              }
            : {}),
        });
      }
      const nextPageToken = data.nextPageToken?.trim();
      if (!nextPageToken || seenPageTokens.has(nextPageToken)) break;
      seenPageTokens.add(nextPageToken);
      pageToken = nextPageToken;
    }
    return ingestModelCatalogEntries("gemini", entries);
  },
  async ping(auth: ProviderAuth): Promise<void> {
    if (!auth.apiKey) throw new Error("Gemini API key is required");
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(auth.apiKey)}`,
    );
    await readJson<unknown>(response);
  },
  complete(
    request: CompletionRequest,
    auth: ProviderAuth,
  ): Promise<CompletionResult> {
    return executeGeminiComplete(request, auth);
  },
  stream(
    request: CompletionRequest,
    auth: ProviderAuth,
    onToken: (token: string) => void,
  ): Promise<CompletionResult> {
    return executeGeminiStream(request, auth, onToken);
  },
};

export interface GeminiExecutionOptions {
  readonly provider?: ProviderId | undefined;
  readonly baseUrl?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly apiKeyQuery?: boolean | undefined;
  readonly displayName?: string | undefined;
  readonly forwardSessionAffinity?: boolean | undefined;
  readonly thinkingConfig?: GeminiBodyOptions["thinkingConfig"];
}

function geminiRequestUrl(
  baseUrl: string,
  model: string,
  stream: boolean,
  apiKey: string | undefined,
  apiKeyQuery: boolean,
): string {
  const method = stream ? "streamGenerateContent?alt=sse" : "generateContent";
  const url = `${baseUrl.replace(/\/+$/, "")}/models/${encodeURIComponent(model)}:${method}`;
  if (!apiKeyQuery || !apiKey) return url;
  return `${url}${stream ? "&" : "?"}key=${encodeURIComponent(apiKey)}`;
}

function geminiExecutionConfig(
  request: CompletionRequest,
  options: GeminiExecutionOptions,
) {
  const provider = options.provider ?? "gemini";
  return {
    provider,
    model: request.model ?? defaultModels[provider],
    baseUrl: options.baseUrl ?? GEMINI_API_BASE_URL,
    headers: options.headers ?? { "content-type": "application/json" },
  };
}

export async function executeGeminiComplete(
  request: CompletionRequest,
  auth: ProviderAuth,
  options: GeminiExecutionOptions = {},
): Promise<CompletionResult> {
  if (!auth.apiKey && options.apiKeyQuery !== false) {
    throw new Error("Gemini API key is required");
  }
  const { provider, model, baseUrl, headers } = geminiExecutionConfig(request, options);
  const response = await generationFetch(
    geminiRequestUrl(baseUrl, model, false, auth.apiKey, options.apiKeyQuery !== false),
    {
      method: "POST",
      signal: request.signal ?? null,
      headers: { ...headers },
      body: geminiBody(request, false, {
        provider,
        endpoint: baseUrl,
        ...(options.thinkingConfig ? { thinkingConfig: options.thinkingConfig } : {}),
      }),
    },
    options.forwardSessionAffinity ?? true,
  );
  const data = await readJson<{
    candidates?: Array<{
      content?: {
        parts?: Array<{
          text?: string;
          thought?: boolean;
          thoughtSignature?: string;
          functionCall?: {
            name?: string;
            args?: Record<string, unknown>;
            id?: string;
          };
        }>;
      };
      finishReason?: string;
    }>;
    usageMetadata?: unknown;
  }>(response);
  const parts = data.candidates?.[0]?.content?.parts ?? [];
  const parsed = parseGeminiFunctionCalls(parts);
  const reasoningArtifacts = geminiReasoningArtifacts(
    provider,
    model,
    parsed.reasoningParts,
    baseUrl,
  );
  if (!parsed.text && parsed.toolCalls.length === 0) {
    assertGeminiFinishReasonAllowed(
      data.candidates?.[0]?.finishReason,
      options.displayName,
    );
    throw new ProviderError(`${options.displayName ?? "Gemini"} completed without a visible answer.`);
  }
  const usage = withReasoningObservation(
    parseGeminiUsage(data.usageMetadata),
    parsed.reasoningParts.length > 0,
  );
  return {
    text: parsed.text,
    provider,
    model,
    api: "gemini-generate-content",
    ...(parsed.toolCalls.length ? { toolCalls: parsed.toolCalls } : {}),
    ...(reasoningArtifacts ? { reasoningArtifacts } : {}),
    ...(data.candidates?.[0]?.finishReason
      ? { finishReason: data.candidates[0].finishReason }
      : parsed.toolCalls.length
        ? { finishReason: "tool_calls" }
        : {}),
    ...(usage ? { usage } : {}),
  };
}

export async function executeGeminiStream(
  request: CompletionRequest,
  auth: ProviderAuth,
  onToken: (token: string) => void,
  options: GeminiExecutionOptions = {},
): Promise<CompletionResult> {
  if (!auth.apiKey && options.apiKeyQuery !== false) {
    throw new Error("Gemini API key is required");
  }
  const { provider, model, baseUrl, headers } = geminiExecutionConfig(request, options);
  const response = await generationFetch(
    geminiRequestUrl(baseUrl, model, true, auth.apiKey, options.apiKeyQuery !== false),
    {
      method: "POST",
      signal: request.signal ?? null,
      headers: { ...headers },
      body: geminiBody(request, true, {
        provider,
        endpoint: baseUrl,
        ...(options.thinkingConfig ? { thinkingConfig: options.thinkingConfig } : {}),
      }),
    },
    options.forwardSessionAffinity ?? true,
  );
  if (!response.ok) {
    await readJson<unknown>(response);
  }
  if (!response.body) {
    throw new Error(`${options.displayName ?? "Gemini"} returned no stream body`);
  }
  let full = "";
  let visible = "";
  let reasoningChars = 0;
  const collectedParts: Array<{
    text?: string;
    thought?: boolean;
    thoughtSignature?: string;
    functionCall?: {
      name?: string;
      args?: Record<string, unknown>;
      id?: string;
    };
  }> = [];
  let finishReason: string | undefined;
  let streamUsage: TokenUsage | undefined;

  const sseFrames = createSseFrameAssembler();
  for await (const line of readStreamLines(response, {
    signal: request.signal,
    ...streamIdleBudgets(Boolean(request.thinking?.enabled)),
    outputProgress: () => full.length + reasoningChars + collectedParts.length,
  })) {
    const payload = sseFrames.pushLine(line);
    if (payload === undefined) continue;
    if (payload === "[DONE]") break;
    try {
      const parsed = JSON.parse(payload) as {
        usageMetadata?: unknown;
        candidates?: Array<{
          finishReason?: string;
          content?: {
            parts?: Array<{
              text?: string;
              thought?: boolean;
              thoughtSignature?: string;
              functionCall?: {
                name?: string;
                args?: Record<string, unknown>;
                id?: string;
              };
            }>;
          };
        }>;
      };
      const u = parseGeminiUsage(parsed.usageMetadata);
      if (u) streamUsage = u;
      const candidate = parsed.candidates?.[0];
      if (candidate?.finishReason) finishReason = candidate.finishReason;
      const parts = candidate?.content?.parts ?? [];
      for (const part of parts) {
        collectedParts.push(part);
        if (part.functionCall) {
          if (request.onToolCallDelta && part.functionCall.name) {
            const idx = collectedParts.filter((p) => p.functionCall).length - 1;
            const wire = part.functionCall.name;
            request.onToolCallDelta({
              index: idx,
              ...(part.functionCall.id ? { id: part.functionCall.id } : {}),
              name: fromWireName(wire) ?? wire,
              argumentsBytes: JSON.stringify(part.functionCall.args ?? {}).length,
            });
          }
          continue;
        }
        if (!part.text) continue;
        if (part.thought) {
          reasoningChars += part.text.length;
          emitStreamReasoningDelta(request.onStreamEvent, part.text);
        } else {
          visible += part.text;
          full += part.text;
          onToken(part.text);
        }
      }
      if (u) observeStreamUsage(u);
    } catch (frameError) {
      if (!(frameError instanceof SyntaxError)) throw frameError;
    }
  }
  let geminiToolArgumentBytes = 0;
  for (const part of collectedParts) {
    if (part.functionCall) {
      geminiToolArgumentBytes += JSON.stringify(part.functionCall.args ?? {}).length;
    }
  }
  requireTerminalProof({
    provider: options.displayName ?? "Gemini",
    policy: GEMINI_STREAM_TERMINAL,
    signal: finishReason ? "finish-reason" : undefined,
    answerBytes: visible.length,
    reasoningBytes: reasoningChars,
    toolArgumentBytes: geminiToolArgumentBytes,
  });
  const toolParsed = parseGeminiFunctionCalls(collectedParts);
  const reasoningArtifacts = geminiReasoningArtifacts(
    provider,
    model,
    toolParsed.reasoningParts,
    baseUrl,
  );
  emitStreamReasoningArtifacts(request.onStreamEvent, reasoningArtifacts);
  if (!visible.trim() && toolParsed.toolCalls.length === 0) {
    assertGeminiFinishReasonAllowed(finishReason, options.displayName);
    throw new ProviderError(`${options.displayName ?? "Gemini"} completed without a visible answer.`);
  }
  const usage = withReasoningObservation(
    streamUsage,
    toolParsed.reasoningParts.length > 0,
  );
  return {
    text: full,
    provider,
    model,
    api: "gemini-generate-content",
    ...(toolParsed.toolCalls.length ? { toolCalls: toolParsed.toolCalls } : {}),
    ...(reasoningArtifacts ? { reasoningArtifacts } : {}),
    ...(finishReason
      ? { finishReason }
      : toolParsed.toolCalls.length
        ? { finishReason: "tool_calls" }
        : {}),
    ...(usage ? { usage } : {}),
  };
}

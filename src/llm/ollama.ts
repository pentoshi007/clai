import type { CompletionRequest, CompletionResult, NativeToolCall } from "../types.js";
import {
  defaultModels,
  type LlmProvider,
  type ProviderAuth,
} from "./provider.js";
import {
  imageCapableMessages,
  ingestOpenAiModelCatalog,
  readJson,
  readStreamLines,
  streamIdleBudgets,
} from "./http.js";
import { generationFetch, observeGenerationStreamEvent } from "./operation-usage.js";
import {
  parseOllamaToolCalls,
  toOllamaToolMessages,
  toOllamaTools,
} from "./adapters/ollama-tools.js";
import { modelContextWindow, parseOllamaUsage } from "./token-usage.js";
import { resolveSampling } from "./sampling.js";
import { compileRequestPlan } from "./request-plan.js";
import { OLLAMA_STREAM_TERMINAL, PartialStreamError } from "./stream-terminal.js";
import { OLLAMA_MAX_NUM_CTX, registerOllamaModelLimits } from "./ollama-model-limits.js";
import { onModelListInvalidated } from "./model-list-cache.js";

const OLLAMA_DEFAULT_NUM_PREDICT = 4_096;
const OLLAMA_KEEP_ALIVE = "5m";

export function ollamaOptions(
  model: string,
  request: {
    temperature?: number | undefined;
    maxTokens?: number | undefined;
    reasoningEnabled?: boolean | undefined;
  },
): Record<string, unknown> {
  const sampling = resolveSampling({
    provider: "ollama",
    model,
    reasoningEnabled: request.reasoningEnabled,
    requestedTemperature: request.temperature,
  });
  return {
    temperature: sampling.temperature,
    ...(sampling.topP !== undefined ? { top_p: sampling.topP } : {}),
    num_ctx: Math.min(modelContextWindow(model, "ollama"), OLLAMA_MAX_NUM_CTX),
    num_predict: request.maxTokens ?? OLLAMA_DEFAULT_NUM_PREDICT,
  };
}

function base(auth: ProviderAuth): string {
  return (auth.baseUrl ?? auth.apiKey ?? "http://localhost:11434").replace(
    /\/$/,
    "",
  );
}

function ollamaChatBody(
  request: CompletionRequest,
  auth: ProviderAuth,
  stream: boolean,
): { model: string; body: Record<string, unknown> } {
  const model = request.model ?? defaultModels.ollama;
  const plan = compileRequestPlan({
    provider: "ollama",
    model,
    messages: request.messages,
    stream,
    endpoint: base(auth),
    reasoning: request.thinking,
    tools: request.tools,
    temperature: request.temperature,
    maxTokens: request.maxTokens,
  });
  const body: Record<string, unknown> = {
    model,
    messages: toOllamaToolMessages(
      imageCapableMessages("ollama", model, [...plan.timeline.messages]),
    ),
    stream,
    options: ollamaOptions(model, {
      temperature: plan.controls.temperature,
      maxTokens: plan.controls.requestedMaxTokens,
      reasoningEnabled: Boolean(plan.controls.reasoning?.enabled),
    }),
    keep_alive: OLLAMA_KEEP_ALIVE,
  };
  if (plan.tools.definitions.length) {
    body.tools = toOllamaTools([...plan.tools.definitions]);
  }
  return { model, body };
}

let cachedOllamaModels: string[] | null = null;
let cachedOllamaBase = "";
let lastOllamaFetchTime = 0;
const OLLAMA_CACHE_TTL_MS = 60 * 1000;

onModelListInvalidated("ollama", () => {
  lastOllamaFetchTime = 0;
});

type OllamaFrame = {
  message?: { content?: string; thinking?: string; tool_calls?: Parameters<typeof parseOllamaToolCalls>[0] };
  error?: string;
  done?: boolean;
  prompt_eval_count?: number;
  eval_count?: number;
};

function parseOllamaFrame(line: string): OllamaFrame | undefined {
  if (!line.trim()) return undefined;
  let frame: OllamaFrame;
  try {
    frame = JSON.parse(line) as OllamaFrame;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (typeof frame.error === "string" && frame.error.trim()) throw new Error(`Ollama: ${frame.error}`);
  return frame;
}

function ollamaResult(model: string, text: string, toolCalls: NativeToolCall[], frame: OllamaFrame): CompletionResult {
  const usage = parseOllamaUsage(frame);
  return {
    text, provider: "ollama", model, api: "ollama-chat",
    ...(toolCalls.length ? { toolCalls, finishReason: "tool_calls" } : {}),
    ...(usage ? { usage } : {}),
  };
}

export const ollamaProvider: LlmProvider = {
  id: "ollama",
  displayName: "Ollama",
  defaultModel: defaultModels.ollama,
  envVar: "OLLAMA_HOST",
  validateKey: (key: string) => /^https?:\/\/.+/.test(key),
  async listModels(auth: ProviderAuth): Promise<string[]> {
    const endpoint = base(auth);
    const now = Date.now();
    if (
      cachedOllamaModels &&
      cachedOllamaBase === endpoint &&
      now - lastOllamaFetchTime < OLLAMA_CACHE_TTL_MS
    ) {
      return cachedOllamaModels;
    }
    const response = await fetch(`${endpoint}/api/tags`);
    if (!response.ok) {
      throw new Error(`Failed to list Ollama models: HTTP ${response.status}`);
    }
    const data = await readJson<unknown>(response);
    const models = ingestOpenAiModelCatalog("ollama", data);
    await registerOllamaModelLimits(endpoint, data);
    if (models.length > 0) {
      cachedOllamaModels = models;
      cachedOllamaBase = endpoint;
      lastOllamaFetchTime = now;
    }
    return models;
  },
  async ping(auth: ProviderAuth): Promise<void> {
    const response = await fetch(`${base(auth)}/api/tags`);
    await readJson<unknown>(response);
  },
  async complete(
    request: CompletionRequest,
    auth: ProviderAuth,
  ): Promise<CompletionResult> {
    const { model, body } = ollamaChatBody(request, auth, false);
    const response = await generationFetch(`${base(auth)}/api/chat`, {
      method: "POST",
      signal: request.signal ?? null,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await readJson<OllamaFrame>(response);
    const toolCalls = parseOllamaToolCalls(data.message?.tool_calls);
    const text = data.message?.content?.trim() ?? "";
    if (!text && toolCalls.length === 0) {
      throw new Error("Ollama returned no completion text");
    }
    return ollamaResult(model, text, toolCalls, data);
  },
  async stream(
    request: CompletionRequest,
    auth: ProviderAuth,
    onToken: (token: string) => void,
  ): Promise<CompletionResult> {
    const { model, body } = ollamaChatBody(request, auth, true);
    const response = await generationFetch(`${base(auth)}/api/chat`, {
      method: "POST",
      signal: request.signal ?? null,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      await readJson<unknown>(response);
    }
    if (!response.body) {
      throw new Error("Ollama returned no stream body");
    }
    let full = "";
    let reasoningBytes = 0;
    const toolCalls: NativeToolCall[] = [];
    for await (const line of readStreamLines(response, {
      signal: request.signal,
      ...streamIdleBudgets(Boolean(request.thinking?.enabled)),
      outputProgress: () => full.length + reasoningBytes + toolCalls.length,
    })) {
      const frame = parseOllamaFrame(line);
      if (!frame) continue;
      const { content, thinking, tool_calls } = frame.message ?? {};
      if (typeof thinking === "string") {
        reasoningBytes += thinking.length;
        observeGenerationStreamEvent({ type: "reasoning_delta", text: thinking });
      }
      if (content) {
        full += content;
        onToken(content);
      }
      toolCalls.push(...parseOllamaToolCalls(tool_calls));
      if (frame.done) return ollamaResult(model, full, toolCalls, frame);
    }
    const toolArgumentBytes = toolCalls.reduce((sum, call) => sum + JSON.stringify(call.args ?? {}).length, 0);
    throw new PartialStreamError("Ollama", OLLAMA_STREAM_TERMINAL.proofs, {
      answerBytes: full.length, reasoningBytes, toolArgumentBytes,
    });
  },
};

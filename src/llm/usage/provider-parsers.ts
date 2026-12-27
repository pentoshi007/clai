import {
  configuredPath,
  firstDefined,
  isRecord,
  knownPrompt,
  nonNegInt,
  normalizeTokenUsage,
  numericPathValue,
} from "../token-usage.js";
import type { CompatibleUsageAliases, TokenUsage } from "../token-usage.js";

export type UsageCounter = keyof CompatibleUsageAliases;

const OPENAI_USAGE_PATHS: Readonly<Record<UsageCounter, readonly string[]>> = {
  promptTokens: [
    "prompt_tokens",
    "promptTokens",
    "input_tokens",
    "inputTokens",
  ],
  completionTokens: [
    "completion_tokens",
    "completionTokens",
    "output_tokens",
    "outputTokens",
  ],
  totalTokens: ["total_tokens", "totalTokens"],
  cachedPromptTokens: [
    "prompt_tokens_details.cached_tokens",
    "promptTokensDetails.cachedTokens",
    "input_tokens_details.cached_tokens",
    "inputTokensDetails.cachedTokens",
    "cached_prompt_tokens",
    "cachedPromptTokens",
    "cached_tokens",
    "cachedTokens",
    "cache_read_input_tokens",
    "cacheReadInputTokens",
    "cache_read_tokens",
    "cacheReadTokens",
    "prompt_cache_hit_tokens",
    "promptCacheHitTokens",
  ],
  cacheCreationTokens: [
    "cache_creation_input_tokens",
    "cacheCreationInputTokens",
    "cache_write_input_tokens",
    "cacheWriteInputTokens",
    "cache_write_tokens",
    "cacheWriteTokens",
    "prompt_tokens_details.cache_write_tokens",
    "promptTokensDetails.cacheWriteTokens",
    "input_tokens_details.cache_write_tokens",
    "inputTokensDetails.cacheWriteTokens",
    "prompt_tokens_details.cache_creation_tokens",
    "promptTokensDetails.cacheCreationTokens",
  ],
  uncachedPromptTokens: [
    "prompt_cache_miss_tokens",
    "promptCacheMissTokens",
    "uncached_prompt_tokens",
    "uncachedPromptTokens",
  ],
  reasoningTokens: [
    "completion_tokens_details.reasoning_tokens",
    "completionTokensDetails.reasoningTokens",
    "output_tokens_details.reasoning_tokens",
    "outputTokensDetails.reasoningTokens",
    "reasoning_tokens",
    "reasoningTokens",
  ],
};

const FIREWORKS_PERFORMANCE_PATHS: Readonly<
  Record<UsageCounter, readonly string[]>
> = {
  promptTokens: ["prompt-tokens", "prompt_tokens", "promptTokens"],
  completionTokens: [],
  totalTokens: [],
  cachedPromptTokens: [
    "cached-prompt-tokens",
    "cached_prompt_tokens",
    "cachedPromptTokens",
  ],
  cacheCreationTokens: [],
  uncachedPromptTokens: [
    "uncached-prompt-tokens",
    "uncached_prompt_tokens",
    "uncachedPromptTokens",
  ],
  reasoningTokens: [],
};

function counterFromPaths(
  raw: unknown,
  counter: UsageCounter,
  defaults: Readonly<Record<UsageCounter, readonly string[]>>,
  aliases?: CompatibleUsageAliases | undefined,
): number | undefined {
  const configured = configuredPath(aliases, counter);
  const paths = configured
    ? [configured, ...defaults[counter]]
    : defaults[counter];
  for (const path of paths) {
    const value = numericPathValue(raw, path);
    if (value !== undefined) return value;
  }
  return undefined;
}

function mergeProviderUsage(
  usages: readonly (TokenUsage | undefined)[],
  deriveUncachedFromPrompt = false,
): TokenUsage | undefined {
  const available = usages.filter(
    (usage): usage is TokenUsage => usage !== undefined,
  );
  if (available.length === 0) return undefined;

  const promptUsage = available.find(knownPrompt);
  const promptTokens = promptUsage?.promptTokens;
  const completionTokens = available[0]!.completionTokens;
  const cachedPromptTokens = firstDefined(
    available.map((usage) => usage.cachedPromptTokens),
  );
  const cacheCreationTokens = firstDefined(
    available.map((usage) => usage.cacheCreationTokens),
  );
  const reportedUncached = firstDefined(
    available.map((usage) => usage.uncachedPromptTokens),
  );
  const uncachedPromptTokens =
    reportedUncached ??
    (deriveUncachedFromPrompt &&
    promptTokens !== undefined &&
    cachedPromptTokens !== undefined
      ? Math.max(0, promptTokens - cachedPromptTokens)
      : undefined);
  const reasoningTokens = firstDefined(
    available.map((usage) => usage.reasoningTokens),
  );
  const reasoningObserved = available.some((usage) => usage.reasoningObserved);

  return normalizeTokenUsage({
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    completionTokens,
    totalTokens:
      promptTokens !== undefined
        ? promptTokens + completionTokens
        : available[0]!.totalTokens,
    exact: available.every((usage) => usage.exact),
    ...(cachedPromptTokens !== undefined ? { cachedPromptTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    ...(uncachedPromptTokens !== undefined ? { uncachedPromptTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(reasoningObserved ? { reasoningObserved: true } : {}),
  });
}

const anthropicShapedUsage = (
  raw: Record<string, unknown>,
  aliases: CompatibleUsageAliases | undefined,
): boolean =>
  configuredPath(aliases, "promptTokens") === undefined &&
  raw.prompt_tokens === undefined &&
  raw.promptTokens === undefined &&
  raw.input_tokens_details === undefined &&
  typeof raw.input_tokens === "number" &&
  (typeof raw.cache_read_input_tokens === "number" ||
    typeof raw.cache_creation_input_tokens === "number");

export function parseOpenAiUsage(
  raw: unknown,
  aliases?: CompatibleUsageAliases | undefined,
  previous?: TokenUsage,
): TokenUsage | undefined {
  if (!isRecord(raw)) return undefined;
  if (anthropicShapedUsage(raw, aliases)) return parseAnthropicUsage(raw);
  const read = (key: UsageCounter) => counterFromPaths(raw, key, OPENAI_USAGE_PATHS, aliases);
  const counters = {
    promptTokens: read("promptTokens"),
    completionTokens: read("completionTokens"),
    totalTokens: read("totalTokens"),
    cachedPromptTokens: read("cachedPromptTokens"),
    cacheCreationTokens: read("cacheCreationTokens"),
    uncachedPromptTokens: read("uncachedPromptTokens"),
    reasoningTokens: read("reasoningTokens"),
  };
  if (previous) {
    if (Object.values(counters).every((count) => count === undefined)) return undefined;
    if (counters.promptTokens === undefined && counters.completionTokens === undefined) {
      counters.totalTokens ??= previous.totalTokens;
    }
    if (knownPrompt(previous)) counters.promptTokens ??= previous.promptTokens;
    counters.completionTokens ??= previous.completionTokens;
    counters.cachedPromptTokens ??= previous.cachedPromptTokens;
    counters.cacheCreationTokens ??= previous.cacheCreationTokens;
    counters.uncachedPromptTokens ??= previous.uncachedPromptTokens;
    counters.reasoningTokens ??= previous.reasoningTokens;
  }
  return normalizeTokenUsage(counters);
}

function headerCounter(
  headers: Headers | undefined,
  name: string,
): number | undefined {
  if (!headers) return undefined;
  const value = headers.get(name);
  if (value === null || !value.trim()) return undefined;
  return nonNegInt(Number(value));
}

export function parseFireworksUsage(
  rawUsage: unknown,
  performanceMetrics?: unknown,
  headers?: Headers | undefined,
): TokenUsage | undefined {
  const headerUsage = normalizeTokenUsage({
    promptTokens: headerCounter(headers, "fireworks-prompt-tokens"),
    cachedPromptTokens: headerCounter(
      headers,
      "fireworks-cached-prompt-tokens",
    ),
    exact: true,
  });
  const performanceUsage = isRecord(performanceMetrics)
    ? normalizeTokenUsage({
        promptTokens: counterFromPaths(
          performanceMetrics,
          "promptTokens",
          FIREWORKS_PERFORMANCE_PATHS,
        ),
        cachedPromptTokens: counterFromPaths(
          performanceMetrics,
          "cachedPromptTokens",
          FIREWORKS_PERFORMANCE_PATHS,
        ),
        uncachedPromptTokens: counterFromPaths(
          performanceMetrics,
          "uncachedPromptTokens",
          FIREWORKS_PERFORMANCE_PATHS,
        ),
        exact: true,
      })
    : undefined;
  return mergeProviderUsage(
    [parseOpenAiUsage(rawUsage), performanceUsage, headerUsage],
    true,
  );
}

export function parseAnthropicUsage(raw: unknown): TokenUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const input = nonNegInt(raw.input_tokens);
  const cacheRead = nonNegInt(raw.cache_read_input_tokens);
  const cacheCreate = nonNegInt(raw.cache_creation_input_tokens);
  const promptKnown =
    input !== undefined || cacheRead !== undefined || cacheCreate !== undefined;
  const prompt = (input ?? 0) + (cacheRead ?? 0) + (cacheCreate ?? 0);
  return normalizeTokenUsage({
    ...(promptKnown ? { promptTokens: prompt } : {}),
    completionTokens: nonNegInt(raw.output_tokens),
    ...(cacheRead !== undefined ? { cachedPromptTokens: cacheRead } : {}),
    ...(cacheCreate !== undefined ? { cacheCreationTokens: cacheCreate } : {}),
    exact: true,
  });
}

function anthropicInput(usage: TokenUsage | undefined): number | undefined {
  if (!knownPrompt(usage)) return undefined;
  return Math.max(0, usage.promptTokens - (usage.cachedPromptTokens ?? 0) - (usage.cacheCreationTokens ?? 0));
}

export function mergeAnthropicStreamUsage(
  previous: TokenUsage | undefined,
  current: TokenUsage,
  delta?: unknown,
): TokenUsage {
  const input = isRecord(delta) ? nonNegInt(delta.input_tokens) : anthropicInput(current);
  const output = isRecord(delta) ? nonNegInt(delta.output_tokens) : current.completionTokens;
  const fresh = input ?? anthropicInput(previous);
  const cachedPromptTokens = current.cachedPromptTokens ?? previous?.cachedPromptTokens;
  const cacheCreationTokens = current.cacheCreationTokens ?? previous?.cacheCreationTokens;
  const promptKnown = fresh !== undefined || cachedPromptTokens !== undefined || cacheCreationTokens !== undefined;
  return normalizeTokenUsage({
    promptTokens: promptKnown ? (fresh ?? 0) + (cachedPromptTokens ?? 0) + (cacheCreationTokens ?? 0) : undefined,
    completionTokens: output ?? previous?.completionTokens ?? 0,
    cachedPromptTokens,
    cacheCreationTokens,
    uncachedPromptTokens: current.uncachedPromptTokens ?? previous?.uncachedPromptTokens,
    reasoningTokens: current.reasoningTokens ?? previous?.reasoningTokens,
  })!;
}

export function parseGeminiUsage(raw: unknown): TokenUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const prompt = nonNegInt(raw.promptTokenCount) ?? nonNegInt(raw.prompt_token_count);
  const toolPrompt =
    nonNegInt(raw.toolUsePromptTokenCount) ?? nonNegInt(raw.tool_use_prompt_token_count);
  const candidates =
    nonNegInt(raw.candidatesTokenCount) ?? nonNegInt(raw.candidates_token_count);
  const thoughts = nonNegInt(raw.thoughtsTokenCount) ?? nonNegInt(raw.thoughts_token_count);
  return normalizeTokenUsage({
    ...(prompt !== undefined || toolPrompt !== undefined
      ? { promptTokens: (prompt ?? 0) + (toolPrompt ?? 0) }
      : {}),
    ...(candidates !== undefined || thoughts !== undefined
      ? { completionTokens: (candidates ?? 0) + (thoughts ?? 0) }
      : {}),
    totalTokens:
      nonNegInt(raw.totalTokenCount) ?? nonNegInt(raw.total_token_count),
    cachedPromptTokens:
      nonNegInt(raw.cachedContentTokenCount) ??
      nonNegInt(raw.cached_content_token_count),
    reasoningTokens: thoughts,
    exact: true,
  });
}

export function parseOllamaUsage(raw: {
  prompt_eval_count?: number | undefined;
  eval_count?: number | undefined;
}): TokenUsage | undefined {
  return normalizeTokenUsage({
    promptTokens: raw.prompt_eval_count,
    completionTokens: raw.eval_count,
    exact: true,
  });
}

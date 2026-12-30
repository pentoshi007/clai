import { customProfileSpecFor, usesLiveCatalog } from "./custom-profile-resolver.js";
import type { ProviderId } from "../types.js";
import { modelCatalogFacts } from "./capabilities.js";
import { observedOutputCap, rememberedModelLimits } from "./model-limit-store.js";

const CONTEXT_WINDOW_RULES: ReadonlyArray<{
  pattern: RegExp;
  tokens: number;
}> = [
  { pattern: /claude-(?:fable|mythos)-5/i, tokens: 1_000_000 },
  { pattern: /claude-(?:opus|sonnet)-5/i, tokens: 1_000_000 },
  { pattern: /claude-(?:opus|sonnet)-4\.[678]/i, tokens: 1_000_000 },
  { pattern: /claude-(?:opus|sonnet)-4/i, tokens: 200_000 },
  { pattern: /claude-haiku-4/i, tokens: 200_000 },
  { pattern: /claude-3-7/i, tokens: 200_000 },
  { pattern: /claude-3-5/i, tokens: 200_000 },
  { pattern: /claude-3/i, tokens: 200_000 },
  { pattern: /gpt-6/i, tokens: 400_000 },
  { pattern: /gpt-5\.[456](?:[-.]|$)/i, tokens: 1_050_000 },
  { pattern: /gpt-5/i, tokens: 400_000 },
  { pattern: /gpt-4\.1/i, tokens: 1_047_576 },
  { pattern: /gpt-4o/i, tokens: 128_000 },
  { pattern: /gpt-4-turbo/i, tokens: 128_000 },
  { pattern: /gpt-4-32k/i, tokens: 32_768 },
  { pattern: /^gpt-4(?:-\d{4})?$/i, tokens: 8_192 },
  { pattern: /gpt-4/i, tokens: 128_000 },
  { pattern: /o3/i, tokens: 200_000 },
  { pattern: /o4/i, tokens: 200_000 },
  { pattern: /o1/i, tokens: 200_000 },
  { pattern: /gemini-(?:helium|4-(?:hydrogen|carbon|neon))/i, tokens: 1_048_576 },
  { pattern: /gemini-(?:[3-9]|[1-9]\d)/i, tokens: 1_048_576 },
  { pattern: /gemini-2\.5/i, tokens: 1_048_576 },
  { pattern: /gemini-2\.0/i, tokens: 1_048_576 },
  { pattern: /gemini-1\.5/i, tokens: 1_048_576 },
  { pattern: /gemini/i, tokens: 128_000 },
  { pattern: /llama-4/i, tokens: 128_000 },
  { pattern: /llama-3\.3/i, tokens: 128_000 },
  { pattern: /llama-3\.1/i, tokens: 128_000 },
  { pattern: /llama-3/i, tokens: 128_000 },
  { pattern: /deepseek-v4/i, tokens: 1_000_000 },
  { pattern: /deepseek/i, tokens: 128_000 },
  { pattern: /qwen3\.7/i, tokens: 1_000_000 },
  { pattern: /qwen3\.(?:8|6|5)/i, tokens: 262_144 },
  { pattern: /qwen3/i, tokens: 128_000 },
  { pattern: /qwen2\.5/i, tokens: 128_000 },
  { pattern: /qwen/i, tokens: 128_000 },
  { pattern: /kimi-k3/i, tokens: 1_000_000 },
  { pattern: /kimi-k2/i, tokens: 256_000 },
  { pattern: /kimi/i, tokens: 128_000 },
  { pattern: /glm-?5\.2/i, tokens: 1_000_000 },
  { pattern: /glm-?5/i, tokens: 200_000 },
  { pattern: /glm-?4\.[56]/i, tokens: 200_000 },
  { pattern: /glm-?4/i, tokens: 128_000 },
  { pattern: /minimax-text-01/i, tokens: 4_000_000 },
  { pattern: /minimax-m3/i, tokens: 1_000_000 },
  { pattern: /minimax-m2\.7/i, tokens: 204_800 },
  { pattern: /minimax/i, tokens: 128_000 },
  { pattern: /mimo-v2\.[56]/i, tokens: 1_000_000 },
  { pattern: /mimo/i, tokens: 128_000 },
  { pattern: /gpt-oss/i, tokens: 128_000 },
  { pattern: /nemotron/i, tokens: 128_000 },
  { pattern: /muse-spark|muse-(?:wonder-1\.0|ember-1\.[01])(?:$|[-/])/i, tokens: 1_048_576 },
];

const DEFAULT_CONTEXT_WINDOW = 250_000;

export const MIN_CUSTOM_CONTEXT_LIMIT_TOKENS = 20_000;

const PROVIDER_CONTEXT_OVERRIDES: Partial<
  Record<ProviderId, ReadonlyArray<{ pattern: RegExp; tokens: number }>>
> = {
  mimo: [
    { pattern: /-asr$/i, tokens: 32_768 },
    { pattern: /-tts/i, tokens: 32_768 },
    { pattern: /^mimo-v2\.[56]/i, tokens: 1_000_000 },
  ],
  tokenrouter: [
    { pattern: /^(?:[a-z0-9-]+\/)?deepseek-v4-(?:pro|flash)$/i, tokens: 1_000_000 },
    { pattern: /^(?:[a-z0-9-]+\/)?minimax-m3$/i, tokens: 524_288 },
    { pattern: /^(?:[a-z0-9-]+\/)?minimax-m2p7$/i, tokens: 196_608 },
    { pattern: /^(?:[a-z0-9-]+\/)?kimi-k2(?:p\d|\.\d)/i, tokens: 262_144 },
    { pattern: /^(?:[a-z0-9-]+\/)?qwen3p\d-plus$/i, tokens: 262_144 },
    { pattern: /^(?:[a-z0-9-]+\/)?glm-5p1(?:-fast)?$/i, tokens: 202_752 },
    { pattern: /^(?:[a-z0-9-]+\/)?gpt-oss-120b$/i, tokens: 131_072 },
  ],
};

export function modelContextWindow(
  model: string | undefined,
  provider?: ProviderId | undefined,
): number {
  return resolveContextWindow({ provider, model }).tokens;
}

export function providerAdvertisedContextWindow(
  provider: ProviderId | undefined,
  model: string | undefined,
): number | undefined {
  if (!provider || !model) return undefined;
  return (
    providerContextOverrideTokens(provider, model) ??
    discoveredContextWindowTokens(provider, model)
  );
}

function isZenModel(provider: ProviderId | undefined, model: string): boolean {
  return provider === "free" && !/^free-2\//i.test(model.trim());
}

function discoveredContextWindowTokens(provider: ProviderId, model: string): number | undefined {
  if (usesLiveCatalog(provider)) {
    return positiveTokens(customProfileSpecFor(provider)?.limits?.contextTokens) ??
      positiveTokens(modelCatalogFacts(provider, model)?.contextTokens);
  }
  return (
    positiveTokens(modelCatalogFacts(provider, model)?.contextTokens) ??
    (provider === "meta" ? undefined : positiveTokens(rememberedModelLimits(provider, model)?.contextTokens))
  );
}

export type ContextWindowSource =
  | "session-override"
  | "provider"
  | "model-table"
  | "default";

export interface ResolvedContextWindow {
  readonly tokens: number;
  readonly source: ContextWindowSource;
  readonly providerTokens?: number | undefined;
  readonly overrideTokens?: number | undefined;
  readonly clampedToProvider: boolean;
}

export function resolveContextWindow(input: {
  readonly provider?: ProviderId | undefined;
  readonly model?: string | undefined;
  readonly contextLimitTokens?: number | undefined;
}): ResolvedContextWindow {
  const providerTokens = providerAdvertisedContextWindow(input.provider, input.model);
  const override = positiveTokens(input.contextLimitTokens);
  const withProvider = providerTokens !== undefined ? { providerTokens } : {};
  if (override !== undefined && override >= MIN_CUSTOM_CONTEXT_LIMIT_TOKENS) {
    return {
      tokens: override,
      source: "session-override",
      ...withProvider,
      overrideTokens: override,
      clampedToProvider: false,
    };
  }
  if (providerTokens !== undefined) {
    return { tokens: providerTokens, source: "provider", providerTokens, clampedToProvider: false };
  }
  if (!input.model || (input.provider && usesLiveCatalog(input.provider))) {
    return { tokens: DEFAULT_CONTEXT_WINDOW, source: "default", clampedToProvider: false };
  }
  const tableTokens = isZenModel(input.provider, input.model)
    ? undefined
    : tableContextWindow(input.model);
  return tableTokens === undefined
    ? { tokens: DEFAULT_CONTEXT_WINDOW, source: "default", clampedToProvider: false }
    : { tokens: tableTokens, source: "model-table", clampedToProvider: false };
}

export function effectiveContextWindowTokens(
  provider: ProviderId | undefined,
  model: string | undefined,
  contextLimitTokens: number | undefined,
): number {
  return resolveContextWindow({ provider, model, contextLimitTokens }).tokens;
}

function positiveTokens(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.floor(value);
}

function tableContextWindow(model: string): number | undefined {
  return CONTEXT_WINDOW_RULES.find((rule) => rule.pattern.test(model))?.tokens;
}

export function modelMaxOutputTokens(
  provider: ProviderId | string | undefined,
  model: string | undefined,
  profileOutputTokens?: number | undefined,
): number | undefined {
  if (!provider || !model) return profileOutputTokens;
  if (usesLiveCatalog(provider)) {
    return positiveTokens(customProfileSpecFor(provider)?.limits?.outputTokens) ?? modelCatalogFacts(provider, model)?.maxOutputTokens;
  }
  return (
    observedOutputCap(provider, model) ??
    modelCatalogFacts(provider, model)?.maxOutputTokens ??
    (provider === "meta" ? undefined : rememberedModelLimits(provider, model)?.maxOutputTokens) ??
    profileOutputTokens
  );
}

export function nominalModelContextWindow(model: string | undefined): number {
  if (!model) return DEFAULT_CONTEXT_WINDOW;
  return tableContextWindow(model) ?? DEFAULT_CONTEXT_WINDOW;
}

export function providerContextOverrideTokens(
  provider: ProviderId,
  model: string | undefined,
): number | undefined {
  if (!model) return undefined;
  if (isZenModel(provider, model)) {
    return discoveredContextWindowTokens(provider, model) === 200_000 ? 340_000 : undefined;
  }
  const overrides = PROVIDER_CONTEXT_OVERRIDES[provider];
  if (!overrides) return undefined;
  return overrides.find((rule) => rule.pattern.test(model))?.tokens;
}

const PROVIDER_INPUT_TOKEN_BUDGETS: Partial<
  Record<ProviderId, ReadonlyArray<{ pattern: RegExp; tokens: number }>>
> = {};

export function providerInputTokenBudget(
  provider: ProviderId,
  model: string | undefined,
): number | undefined {
  if (!model) return undefined;
  const budgets = PROVIDER_INPUT_TOKEN_BUDGETS[provider];
  if (!budgets) return undefined;
  return budgets.find((rule) => rule.pattern.test(model))?.tokens;
}

import type { ChatMessage, CompletionResult, RequestFingerprintV1, SuccessfulRequestSnapshot } from "../types.js";
import { isProviderMeasuredPrompt } from "./provider-context-usage.js";
import { compareRequestPrefixes } from "./request-fingerprint.js";

export interface PromptCacheReading {
  readonly promptTokens: number;
  readonly cachedPromptTokens: number;
}

type CacheAnchor = SuccessfulRequestSnapshot | readonly ChatMessage[];

interface Observation {
  readonly fingerprint: RequestFingerprintV1 | undefined;
  readonly reading: PromptCacheReading | undefined;
}

const observations = new WeakMap<CacheAnchor, Observation>();

export function promptCacheReading(snapshot: SuccessfulRequestSnapshot | undefined): PromptCacheReading | undefined {
  return snapshot && observations.get(snapshot)?.reading;
}

export function observePromptCache(
  completion: CompletionResult,
  previous?: CacheAnchor,
  current?: CacheAnchor,
) {
  const { provider, model, usage } = completion;
  const prior = previous && observations.get(previous);
  const attempts = completion.operationUsage?.attempts;
  const last = attempts?.at(-1);
  const fingerprint = last?.outcome === "success" ? last.requestFingerprint : undefined;
  const read = usage?.cachedPromptTokens;
  const measured = usage && isProviderMeasuredPrompt(usage);
  const reading = measured && read !== undefined && Number.isFinite(read) && read >= 0
    ? Object.freeze({ promptTokens: usage.promptTokens, cachedPromptTokens: Math.min(read, usage.promptTokens) })
    : undefined;
  if (current) observations.set(current, { fingerprint, reading });
  if (!usage || (read === undefined && usage.cacheCreationTokens === undefined)) return;
  const prefix = compareRequestPrefixes(prior?.fingerprint, fingerprint);
  return {
    provider,
    model,
    promptTokens: measured ? usage.promptTokens : undefined,
    cacheReadTokens: read,
    cacheCreationTokens: usage.cacheCreationTokens,
    hitRatio: reading ? Number((reading.cachedPromptTokens / reading.promptTokens).toFixed(5)) : undefined,
    attempts: attempts?.length,
    prefix: prefix.classification,
    ...("divergence" in prefix ? { divergence: prefix.divergence } : {}),
    ...(prefix.classification !== "unknown" ? { sharedItems: prefix.sharedItems, priorItems: prefix.priorItems } : {}),
  };
}

import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { getConfig, providerCategory } from "../store/config.js";
import type { ChatMessage, ProviderId } from "../types.js";

export const DEFAULT_FS_PASSTHROUGH_CAP_CHARS = 64_000;

export const DEFAULT_FREE_TIER_FAIL_THRESHOLD = 2;

export const ADAPTIVE_MAX_TOKENS_TOOL_STEP = 24_576;
export const ADAPTIVE_MAX_TOKENS_LIGHT = 12_288;
export const ADAPTIVE_MAX_TOKENS_FLOOR = 8_192;
export const LEGACY_MAX_TOKENS = 32_768;
export const MAX_STEP_COMPLETION_TOKENS = 65_536;
export const REASONING_STEP_MAX_TOKENS = 131_072;
export const MAX_OUTPUT_BUDGET_CONTINUATIONS = 1;

export interface ReliabilityPolicy {
  readonly fsPassthroughCapChars: number;
  readonly adaptiveMaxTokens: boolean;
  readonly freeTierContextGuard: boolean;
  readonly freeTierFailThreshold: number;
  readonly toolResultDedup: boolean;
  readonly slimNativePrompt: boolean;
  readonly planDeltas: boolean;
}

function boolEnv(name: string): boolean | undefined {
  const v = process.env[name]?.trim().toLowerCase();
  if (v === undefined || v === "") return undefined;
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  return undefined;
}

function intEnv(name: string): number | undefined {
  const v = process.env[name]?.trim();
  if (!v) return undefined;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : undefined;
}

export function getReliabilityPolicy(): ReliabilityPolicy {
  const cfg = getConfig();
  let fsCap =
    intEnv("CLAI_FS_PASSTHROUGH_CHARS") ??
    cfg.fsPassthroughCapChars ??
    DEFAULT_FS_PASSTHROUGH_CAP_CHARS;
  fsCap = Math.max(8_000, Math.min(fsCap, 400_000));
  return {
    fsPassthroughCapChars: fsCap,
    adaptiveMaxTokens:
      boolEnv("CLAI_ADAPTIVE_MAX_TOKENS") ?? cfg.adaptiveMaxTokens ?? true,
    freeTierContextGuard:
      boolEnv("CLAI_FREE_TIER_GUARD") ?? cfg.freeTierContextGuard ?? true,
    freeTierFailThreshold:
      intEnv("CLAI_FREE_TIER_FAIL_THRESHOLD") ??
      cfg.freeTierFailThreshold ??
      DEFAULT_FREE_TIER_FAIL_THRESHOLD,
    toolResultDedup:
      boolEnv("CLAI_TOOL_RESULT_DEDUP") ?? cfg.toolResultDedup ?? true,
    slimNativePrompt:
      boolEnv("CLAI_SLIM_NATIVE_PROMPT") ?? cfg.slimNativePrompt ?? true,
    planDeltas: boolEnv("CLAI_PLAN_DELTAS") ?? cfg.planDeltas ?? true,
  };
}

export function resolveStepMaxTokens(input: {
  nativeToolsActive: boolean;
  toolsAttached: boolean;
  recoveryNudge?: boolean | undefined;
  truncationDepth?: number | undefined;
  thinkingEnabled?: boolean | undefined;
  minimumTokens?: number | undefined;
  outputTokenLimit?: number | undefined;
  policy?: ReliabilityPolicy | undefined;
}): number {
  const policy = input.policy ?? getReliabilityPolicy();
  const outputTokenLimit = positiveTokens(input.outputTokenLimit);
  const adaptiveBase = (() => {
    if (!policy.adaptiveMaxTokens) return LEGACY_MAX_TOKENS;
    if (input.recoveryNudge) {
      return Math.max(ADAPTIVE_MAX_TOKENS_FLOOR, ADAPTIVE_MAX_TOKENS_LIGHT);
    }
    const adaptive =
      input.toolsAttached || input.nativeToolsActive
        ? ADAPTIVE_MAX_TOKENS_TOOL_STEP
        : ADAPTIVE_MAX_TOKENS_LIGHT;
    if (input.thinkingEnabled) {
      return Math.max(adaptive, LEGACY_MAX_TOKENS);
    }
    return adaptive;
  })();
  const base =
    input.thinkingEnabled && !input.recoveryNudge && outputTokenLimit !== undefined
      ? Math.max(adaptiveBase, Math.min(outputTokenLimit, REASONING_STEP_MAX_TOKENS))
      : adaptiveBase;
  const ceiling = Math.max(
    MAX_STEP_COMPLETION_TOKENS,
    base * 2 ** MAX_OUTPUT_BUDGET_CONTINUATIONS,
  );
  const depth = input.truncationDepth ?? 0;
  const expanded = depth > 0 ? Math.min(ceiling, base * 2 ** depth) : base;
  const withMinimum = Math.min(
    ceiling,
    Math.max(expanded, positiveTokens(input.minimumTokens) ?? 0),
  );
  return outputTokenLimit === undefined
    ? withMinimum
    : Math.min(withMinimum, outputTokenLimit);
}

function positiveTokens(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

export function outputBudgetWasExhausted(input: {
  finishReason?: string | undefined;
  completionTokens?: number | undefined;
  requestedMaxTokens: number;
}): boolean {
  const normalized = input.finishReason
    ?.trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (
    normalized === "length" ||
    normalized === "max_tokens" ||
    normalized === "max_output_tokens" ||
    normalized === "token_limit" ||
    normalized === "output_token_limit"
  ) {
    return true;
  }
  const completionTokens = input.completionTokens ?? 0;
  return (
    completionTokens > 0 &&
    input.requestedMaxTokens > 0 &&
    completionTokens >= input.requestedMaxTokens - 64
  );
}

export function isFreeCloudProvider(provider: ProviderId): boolean {
  return providerCategory[provider] === "free-cloud";
}

export function freeTierGuardNotices(input: {
  provider: ProviderId;
  consecutiveFailures: number;
  policy?: ReliabilityPolicy | undefined;
}): string[] {
  const policy = input.policy ?? getReliabilityPolicy();
  if (!policy.freeTierContextGuard) return [];
  if (!isFreeCloudProvider(input.provider)) return [];
  const notices: string[] = [];
  if (input.consecutiveFailures >= policy.freeTierFailThreshold) {
    notices.push(
      `Free-cloud model failed ${input.consecutiveFailures} time(s) this turn. Switch with /model or /provider, or enable providerFallback for automatic recovery.`,
    );
  }
  return notices;
}

export function hashToolResultContent(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}

interface ReadContext {
  readonly args: Record<string, unknown>;
  readonly header: string;
}

function hasRetainedRead(
  messages: readonly ChatMessage[],
  read: ReadContext,
  content: string,
  pointer: string,
): boolean {
  for (let index = messages.length - 1; index >= 0; index--) {
    const assistant = messages[index]!;
    if (assistant.role !== "assistant") continue;
    const call = assistant.toolCalls?.find((candidate) =>
      candidate.name === "fs.read" && isDeepStrictEqual(candidate.args, read.args),
    );
    if (!call?.id) continue;
    for (let cursor = index + 1; messages[cursor]?.role === "tool"; cursor++) {
      const result = messages[cursor]!;
      if (result.toolCallId !== call.id) continue;
      if (result.name !== "fs.read" || !result.ok) return false;
      if (result.content === read.header + pointer) break;
      return result.content === read.header + content;
    }
  }
  return false;
}

export function dedupeToolContextOutput(input: {
  content: string;
  toolName: string;
  read?: ReadContext | undefined;
  artifactPath?: string | undefined;
  seenHashes: Map<string, { toolName: string; count: number }>;
  messages?: readonly ChatMessage[] | undefined;
  policy?: ReliabilityPolicy | undefined;
}): { content: string; deduped: boolean; hash: string } {
  const policy = input.policy ?? getReliabilityPolicy();
  const hash = hashToolResultContent(input.content);
  const full = { content: input.content, deduped: false, hash };
  if (!policy.toolResultDedup || input.content.length < 400) {
    return full;
  }
  const { read, messages } = input;
  const prior = input.seenHashes.get(hash) ?? { toolName: input.toolName, count: 0 };
  if (prior.count > 0 && messages && !messages.some(
    (message) => message.role === "tool" && message.content.includes(input.content),
  )) {
    prior.count = 0;
  }
  prior.count++;
  input.seenHashes.set(hash, prior);
  const firstRead = prior.count === 1 && read !== undefined && messages !== undefined;
  if (!firstRead && prior.count !== 2) return full;
  const artifact = input.artifactPath
    ? ` Full output: ${input.artifactPath}`
    : "";
  const head = input.content.slice(0, 200).replace(/\s+/g, " ").trim();
  const source = firstRead ? "fs.read with the same arguments in history" : `${prior.toolName} this turn`;
  const content =
    `[duplicate tool output — identical to earlier ${source}; hash=${hash}]${artifact}\n` +
    `Preview: ${head}…\n` +
    `Re-read the prior tool result or artifact if you need the full body; do not assume it changed.`;
  if (content.length >= input.content.length) return full;
  if (firstRead) {
    if (!hasRetainedRead(messages, read, input.content, content)) return full;
    prior.count++;
  }
  return { content, deduped: true, hash };
}

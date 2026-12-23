import { AsyncLocalStorage } from "node:async_hooks";

import type {
  CompletionRequest,
  CompletionResult,
  GenerationAttemptHandle,
  GenerationAttemptInput,
  GenerationAttemptOutcome,
  GenerationAttemptUsageSink,
  RequestFingerprintV1,
  TokenUsage,
} from "../types.js";
import { fingerprintFinalRequest } from "./request-fingerprint.js";
import { sessionCacheAffinityKey } from "./cache-affinity.js";
import { currentSessionAffinity } from "./session-affinity.js";
import { acknowledgeGenerationSubmission } from "./generation-submission.js";
import { recordInterruptedGeneration } from "./generation-metrics.js";
import type { GenerationProgressTracker } from "./generation-progress.js";
import type { ProviderStreamEvent } from "./stream-events.js";

export type AttemptUsageValue =
  | { readonly kind: "known"; readonly value: TokenUsage }
  | { readonly kind: "unknown" };

export interface GenerationAttemptRecord extends GenerationAttemptInput {
  readonly sequence: number;
  readonly outcome: GenerationAttemptOutcome;
  readonly usage: AttemptUsageValue;
  readonly statusCode?: number | undefined;
}

export interface OperationUsageAggregate {
  readonly status: "known" | "partial" | "unknown";
  readonly knownAdmissions: number;
  readonly unknownAdmissions: number;
  readonly usage?: TokenUsage | undefined;
}

export interface OperationUsageSnapshot {
  readonly attempts: readonly GenerationAttemptRecord[];
  readonly aggregate: OperationUsageAggregate;
}

export interface DiscardedAttemptUsage {
  readonly usage: TokenUsage;
  readonly provider: GenerationAttemptInput["provider"];
  readonly model: string;
}

const accountedAttempts = new WeakSet<GenerationAttemptRecord>();

const attemptUsage = (attempt: GenerationAttemptRecord): DiscardedAttemptUsage[] =>
  attempt.usage.kind === "known"
    ? [{ usage: attempt.usage.value, provider: attempt.provider, model: attempt.model }]
    : [];

export function claimDiscardedAttemptUsage(
  snapshot: OperationUsageSnapshot | undefined,
): DiscardedAttemptUsage[] {
  return (snapshot?.attempts ?? []).flatMap((attempt) => {
    if (attempt.outcome === "success" || accountedAttempts.has(attempt)) return [];
    accountedAttempts.add(attempt);
    return attemptUsage(attempt);
  });
}

export function knownAttemptUsage(
  snapshot: OperationUsageSnapshot | undefined,
): DiscardedAttemptUsage[] {
  return (snapshot?.attempts ?? []).flatMap(attemptUsage);
}

function immutableUsage(usage: TokenUsage): TokenUsage {
  return Object.freeze({ ...usage });
}

function immutableRequestFingerprint(
  fingerprint: RequestFingerprintV1,
): RequestFingerprintV1 {
  return Object.freeze({
    ...fingerprint,
    serializer: Object.freeze({ ...fingerprint.serializer }),
    body: Object.freeze({ ...fingerprint.body }),
    sections: Object.freeze(
      fingerprint.sections.map((section) => Object.freeze({ ...section })),
    ),
    prefixes: Object.freeze(
      fingerprint.prefixes.map((prefix) => Object.freeze({ ...prefix })),
    ),
  });
}

function aggregateAttempts(
  attempts: readonly GenerationAttemptRecord[],
): OperationUsageAggregate {
  const known = attempts.filter(
    (attempt): attempt is GenerationAttemptRecord & {
      readonly usage: { readonly kind: "known"; readonly value: TokenUsage };
    } => attempt.usage.kind === "known",
  );
  const unknownAdmissions = attempts.length - known.length;
  if (known.length === 0) {
    return Object.freeze({
      status: "unknown" as const,
      knownAdmissions: 0,
      unknownAdmissions,
    });
  }

  const allAdmissionsKnown = unknownAdmissions === 0;
  const usage: TokenUsage = immutableUsage({
    promptTokens: known.reduce(
      (total, attempt) => total + attempt.usage.value.promptTokens,
      0,
    ),
    completionTokens: known.reduce(
      (total, attempt) => total + attempt.usage.value.completionTokens,
      0,
    ),
    totalTokens: known.reduce(
      (total, attempt) => total + attempt.usage.value.totalTokens,
      0,
    ),
    exact: known.every((attempt) => attempt.usage.value.exact),
    ...(allAdmissionsKnown &&
    known.every(
      (attempt) => attempt.usage.value.cachedPromptTokens !== undefined,
    )
      ? {
          cachedPromptTokens: known.reduce(
            (total, attempt) =>
              total + attempt.usage.value.cachedPromptTokens!,
            0,
          ),
        }
      : {}),
    ...(allAdmissionsKnown &&
    known.every(
      (attempt) => attempt.usage.value.cacheCreationTokens !== undefined,
    )
      ? {
          cacheCreationTokens: known.reduce(
            (total, attempt) =>
              total + attempt.usage.value.cacheCreationTokens!,
            0,
          ),
        }
      : {}),
    ...(allAdmissionsKnown &&
    known.every(
      (attempt) => attempt.usage.value.uncachedPromptTokens !== undefined,
    )
      ? {
          uncachedPromptTokens: known.reduce(
            (total, attempt) =>
              total + attempt.usage.value.uncachedPromptTokens!,
            0,
          ),
        }
      : {}),
    ...(allAdmissionsKnown &&
    known.every(
      (attempt) => attempt.usage.value.reasoningTokens !== undefined,
    )
      ? {
          reasoningTokens: known.reduce(
            (total, attempt) => total + attempt.usage.value.reasoningTokens!,
            0,
          ),
        }
      : {}),
    ...(known.some((attempt) => attempt.usage.value.reasoningObserved)
      ? { reasoningObserved: true }
      : {}),
  });

  return Object.freeze({
    status: unknownAdmissions === 0 ? ("known" as const) : ("partial" as const),
    knownAdmissions: known.length,
    unknownAdmissions,
    usage,
  });
}

function canonicalUsageFromError(error: unknown): TokenUsage | undefined {
  if (!error || typeof error !== "object" || !("usage" in error)) return undefined;
  const usage = (error as { usage?: unknown }).usage;
  if (!usage || typeof usage !== "object") return undefined;
  const value = usage as Partial<TokenUsage>;
  if (
    typeof value.promptTokens !== "number" ||
    typeof value.completionTokens !== "number" ||
    typeof value.totalTokens !== "number" ||
    typeof value.exact !== "boolean"
  ) {
    return undefined;
  }
  return value as TokenUsage;
}

function statusCodeFromError(error: unknown): number | undefined {
  if (!error || typeof error !== "object" || !("status" in error)) return undefined;
  const status = Number((error as { status?: unknown }).status);
  return Number.isFinite(status) && status > 0 ? status : undefined;
}

function withSessionAffinityHeaders(
  init: RequestInit | undefined,
  sessionId: string,
): RequestInit {
  const headers = new Headers(init?.headers ?? undefined);
  if (!headers.has("x-clai-session")) headers.set("x-clai-session", sessionId);
  if (!headers.has("x-session-affinity")) {
    headers.set("x-session-affinity", sessionCacheAffinityKey(sessionId));
  }
  return { ...init, headers };
}

interface GenerationAttemptContext {
  readonly attemptUsage: GenerationAttemptUsageSink | undefined;
  readonly signal: AbortSignal | undefined;
  readonly input: GenerationAttemptInput;
  active?: GenerationAttemptHandle | undefined;
  admissions: number;
  startedAt: number;
  streamUsage?: TokenUsage | undefined;
  progress?: GenerationProgressTracker | undefined;
}

type AttemptScope = { current: GenerationAttemptContext | undefined };
const attemptScopes = new AsyncLocalStorage<AttemptScope>();
const currentAttempt = (): GenerationAttemptContext | undefined => attemptScopes.getStore()?.current;

export function observeStreamUsage(usage: TokenUsage | undefined): void {
  if (unrecordedTransportStorage.getStore()) return;
  const context = currentAttempt();
  if (context && usage) {
    context.streamUsage = usage;
    context.progress?.observeUsage(usage);
  }
}

export function observeGenerationStreamEvent(event: ProviderStreamEvent): void {
  if (unrecordedTransportStorage.getStore()) return;
  currentAttempt()?.progress?.observe(event);
}

const failedAttemptUsage = (
  context: GenerationAttemptContext,
  error: unknown,
): TokenUsage | undefined => canonicalUsageFromError(error) ?? context.streamUsage;

const unrecordedTransportStorage = new AsyncLocalStorage<{ maxOutputTokens?: number }>();

export function withUnrecordedTransport<T>(run: () => T, maxOutputTokens?: number): T {
  return unrecordedTransportStorage.run({ ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}) }, run);
}

export function recordGenerationAttemptOutcome(
  outcome: GenerationAttemptOutcome,
  usage?: TokenUsage,
  statusCode?: number,
): void {
  const context = currentAttempt();
  if (!context?.attemptUsage || context.active) return;
  const handle = context.attemptUsage.begin(context.input);
  handle.complete(outcome, usage, statusCode);
}

function settleActiveAttempt(
  context: GenerationAttemptContext,
  outcome: GenerationAttemptOutcome,
  usage?: TokenUsage,
  statusCode?: number,
): void {
  context.active?.complete(outcome, usage, statusCode);
  context.active = undefined;
}

export function completeGenerationAttempt(
  outcome: GenerationAttemptOutcome,
  usage?: TokenUsage,
  statusCode?: number,
): void {
  const context = currentAttempt();
  if (!context) return;
  settleActiveAttempt(context, outcome, usage, statusCode);
}

function cappedTransportInit(init: RequestInit | undefined, limit: number | undefined): RequestInit | undefined {
  if (limit === undefined || typeof init?.body !== "string") return init;
  const body = JSON.parse(init.body) as Record<string, unknown>;
  for (const key of ["max_tokens", "max_completion_tokens", "max_output_tokens"]) {
    if (typeof body[key] === "number") body[key] = Math.min(body[key], limit);
  }
  return { ...init, body: JSON.stringify(body) };
}

export async function generationFetch(
  input: string | URL | Request,
  init?: RequestInit,
  forwardSessionAffinity = true,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  const affinity = currentSessionAffinity();
  if (affinity && forwardSessionAffinity) init = withSessionAffinityHeaders(init, affinity);
  const unrecorded = unrecordedTransportStorage.getStore();
  if (unrecorded) return fetcher(input, cappedTransportInit(init, unrecorded.maxOutputTokens));
  const context = currentAttempt();
  if (context) {
    context.startedAt = performance.now();
    context.streamUsage = undefined;
    context.progress?.reset(context.startedAt);
  }
  if (!context?.attemptUsage) {
    const response = await fetcher(input, init);
    if (response.ok) acknowledgeGenerationSubmission();
    return response;
  }
  return fetchWithAdmission(context, context.attemptUsage, input, init, fetcher);
}

function fingerprintEndpoint(input: string | URL | Request): string | undefined {
  if (input instanceof URL) return input.origin + input.pathname;
  const value = typeof input === "string" ? input : input.url;
  if (!URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.origin + url.pathname;
}

async function fetchWithAdmission(
  context: GenerationAttemptContext,
  usage: GenerationAttemptUsageSink,
  input: string | URL | Request,
  init: RequestInit | undefined,
  fetcher: typeof fetch,
): Promise<Response> {
  if (context.active) {
    throw new Error("generation admission started before the prior admission settled");
  }
  const reason =
    context.admissions === 0 ? context.input.reason : "provider-retry";
  const requestFingerprint = fingerprintFinalRequest(context.input, init?.body, fingerprintEndpoint(input));
  context.admissions += 1;
  context.active = usage.begin({
    provider: context.input.provider,
    model: context.input.model,
    mode: context.input.mode,
    reason,
    ...(requestFingerprint ? { requestFingerprint } : {}),
  });
  try {
    const response = await fetcher(input, init);
    if (!response.ok) {
      settleActiveAttempt(context, "failure", undefined, response.status);
    } else {
      acknowledgeGenerationSubmission();
    }
    return response;
  } catch (error) {
    settleActiveAttempt(
      context,
      context.signal?.aborted ? "cancelled" : "failure",
      failedAttemptUsage(context, error),
      statusCodeFromError(error),
    );
    throw error;
  }
}

function completedGeneration(context: GenerationAttemptContext, result: CompletionResult): CompletionResult {
  const generationDurationMs = result.generationDurationMs ?? Math.max(0, performance.now() - context.startedAt);
  settleActiveAttempt(context, "success", result.usage);
  if (!context.progress || result.generationProgress !== undefined) return { ...result, generationDurationMs };
  const progress = context.progress.finish(generationDurationMs, result.usage, result.toolCalls);
  return { ...result, generationDurationMs, generationProgress: progress ?? null };
}

function interruptedGeneration(context: GenerationAttemptContext, error: unknown, usage: TokenUsage | undefined): void {
  const elapsed = performance.now() - context.startedAt;
  const progress = context.progress ? context.progress.finish(elapsed, usage) ?? null : undefined;
  recordInterruptedGeneration(error, usage, elapsed, progress);
}

export async function runGenerationAttempt(
  request: CompletionRequest,
  input: GenerationAttemptInput,
  run: () => Promise<CompletionResult>,
): Promise<CompletionResult> {
  const { attemptUsage, signal, purpose, onGenerationProgress } = request;
  const track = input.mode === "stream" && (purpose === undefined || purpose === "turn");
  const tracker = track && onGenerationProgress ? await import("./generation-progress.js") : undefined;
  const context: GenerationAttemptContext = { attemptUsage, signal, input, admissions: 0, startedAt: performance.now() };
  if (tracker && onGenerationProgress) {
    context.progress = new tracker.GenerationProgressTracker(onGenerationProgress, context.startedAt, signal);
  }
  const scope: AttemptScope = { current: context };
  return attemptScopes.run(scope, async () => {
    try {
      const result = await run();
      acknowledgeGenerationSubmission();
      return completedGeneration(context, result);
    } catch (error) {
      const usage = failedAttemptUsage(context, error);
      const cancelled = signal?.aborted;
      if (cancelled) interruptedGeneration(context, error, usage);
      settleActiveAttempt(
        context,
        cancelled ? "cancelled" : "failure",
        usage,
        statusCodeFromError(error),
      );
      throw error;
    } finally {
      scope.current = undefined;
      context.progress?.close();
    }
  });
}

export class OperationUsageRecorder implements GenerationAttemptUsageSink {
  private nextSequence = 1;
  private readonly records = new Map<number, GenerationAttemptRecord>();

  begin(input: GenerationAttemptInput): GenerationAttemptHandle {
    const sequence = this.nextSequence;
    this.nextSequence += 1;
    let completed = false;
    return Object.freeze({
      complete: (
        outcome: GenerationAttemptOutcome,
        usage?: TokenUsage,
        statusCode?: number,
      ): void => {
        if (completed) return;
        completed = true;
        const { requestFingerprint, ...attemptInput } = input;
        const record: GenerationAttemptRecord = Object.freeze({
          ...attemptInput,
          ...(requestFingerprint
            ? { requestFingerprint: immutableRequestFingerprint(requestFingerprint) }
            : {}),
          sequence,
          outcome,
          usage: usage
            ? Object.freeze({ kind: "known" as const, value: immutableUsage(usage) })
            : Object.freeze({ kind: "unknown" as const }),
          ...(statusCode !== undefined ? { statusCode } : {}),
        });
        this.records.set(sequence, record);
      },
    });
  }

  snapshot(): OperationUsageSnapshot {
    const attempts = Object.freeze(
      [...this.records.values()].sort((left, right) => left.sequence - right.sequence),
    );
    return Object.freeze({ attempts, aggregate: aggregateAttempts(attempts) });
  }
}

import { AsyncLocalStorage } from "node:async_hooks";
import type { GenerationAttemptHandle, GenerationAttemptInput, GenerationAttemptUsageSink, TokenUsage } from "../types.js";
import type { GenerationProgressTracker } from "./generation-progress.js";

export interface GenerationAttemptContext {
  readonly attemptUsage: GenerationAttemptUsageSink | undefined;
  readonly signal: AbortSignal | undefined;
  readonly input: GenerationAttemptInput;
  active?: GenerationAttemptHandle | undefined;
  admissions: number;
  startedAt: number;
  streamUsage?: TokenUsage | undefined;
  progress?: GenerationProgressTracker | undefined;
}

export type AttemptScope = { current: GenerationAttemptContext | undefined };
export const attemptScopes = new AsyncLocalStorage<AttemptScope>();
export const unrecordedTransportStorage = new AsyncLocalStorage<{ maxOutputTokens?: number }>();
export const currentAttempt = (): GenerationAttemptContext | undefined => attemptScopes.getStore()?.current;

export function observeToolArguments(index: number, snapshot: string): void {
  if (unrecordedTransportStorage.getStore()) return;
  currentAttempt()?.progress?.observeToolArguments(index, snapshot);
}

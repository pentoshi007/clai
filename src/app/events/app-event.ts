import type { ContextAttemptReference, ContextSnapshotScope } from "../../llm/context-snapshot.js";
import type { GenerationMetrics } from "../../llm/generation-metrics.js";
import type { SessionPlan } from "../../store/plan.js";
import type { ProviderId, UsageCharge } from "../../types.js";
import type { TurnEndSummary } from "../../agent/turn-end.js";
import type { GoalUpdate } from "../controllers/goal-types.js";


export type Brand<T, B extends string> = T & { readonly __brand: B };

export type SessionId = Brand<string, "SessionId">;
export type TurnId = Brand<string, "TurnId">;
export type MessageId = Brand<string, "MessageId">;
export type ToolCallId = Brand<string, "ToolCallId">;
export type PlanId = Brand<string, "PlanId">;
export type TaskId = Brand<string, "TaskId">;

export const asSessionId = (value: string): SessionId => value as SessionId;
export const asTurnId = (value: string): TurnId => value as TurnId;
export const asMessageId = (value: string): MessageId => value as MessageId;
export const asToolCallId = (value: string): ToolCallId => value as ToolCallId;
export const asPlanId = (value: string): PlanId => value as PlanId;
export const asTaskId = (value: string): TaskId => value as TaskId;

export const APP_EVENT_VERSION = 1 as const;

export interface AppEvent<TType extends string, TPayload> {
  readonly id: string;
  readonly version: typeof APP_EVENT_VERSION;
  readonly sequence: number;
  readonly sessionId: SessionId;
  readonly turnId?: TurnId | undefined;
  readonly timestamp: number;
  readonly type: TType;
  readonly payload: TPayload;
}


export interface OutputChunkRef {
  readonly toolCallId: ToolCallId;
  readonly chunkBytes: number;
  readonly totalBytes: number;
}

export interface AppEventPayloads {
  "turn-started": {
    readonly prompt: string;
    readonly displayPrompt?: string | null | undefined;
  };
  status: { readonly text: string; readonly step?: number | undefined };
  "thinking-delta": { readonly text: string; readonly reasoningId: string };
  "thinking-block": {
    readonly messageId: MessageId;
    readonly content: string;
    readonly reasoningId: string;
    readonly beforeOutput?: { readonly afterSequence: number; readonly privateReasoningTokens?: number | undefined } | undefined;
  };
  "assistant-delta": { readonly text: string };
  "user-steer": {
    readonly text: string;
    readonly displayPrompt?: string | null | undefined;
  };
  "assistant-message": { readonly messageId: MessageId; readonly text: string };
  notice: { readonly level: "info" | "warn"; readonly text: string };
  "tool-call": {
    readonly toolCallId: ToolCallId;
    readonly name: string;
    readonly argsDisplay: string;
    readonly pending?: boolean | undefined;
  };

  "tool-started": {
    readonly toolCallId: ToolCallId;
  };
  "foreground-shell": {
    readonly toolEventId: string | undefined;
    readonly jobId: string | undefined;
  };
  "tool-output": { readonly ref: OutputChunkRef };
  "tool-result": {
    readonly toolCallId: ToolCallId;
    readonly ok: boolean;
    readonly exitCode?: number | undefined;
    readonly runFailure?: boolean | undefined;
    readonly summary: string;
    readonly artifactPath?: string | undefined;
    readonly fileChanges?:
      | import("../../tools/file-diff.js").FileChange[]
      | undefined;
  };
  "tool-blocked": {
    readonly toolCallId: ToolCallId;
    readonly name: string;
    readonly reason: string;
  };
  "plan-updated": { readonly planId: PlanId; readonly plan: SessionPlan };
  "plan-cleared": { readonly planId: PlanId };
  "confirm-requested": {
    readonly requestId: string;
    readonly kind:
      | "tool"
      | "pentest"
      | "reset"
      | "continue"
      | "plan"
      | "switch";
    readonly prompt: string;
  };
  "compaction-started": {
    readonly compactionId: string;
    readonly beforeTokens: number;
    readonly measurement?: "provider-reported" | "estimated" | undefined;
  };
  "compaction-delta": {
    readonly compactionId: string;
    readonly text: string;
    readonly replace?: boolean | undefined;
  };
  "compaction-completed": {
    readonly compactionId: string;
    readonly summary: string;
    readonly beforeTokens: number;
    readonly afterTokens?: number | undefined;
    readonly measurement?: "provider-reported" | "estimated" | undefined;
    readonly contextScope: Extract<
      ContextSnapshotScope,
      "message-history" | "assembled-request"
    >;
  };
  "compaction-failed": {
    readonly compactionId: string;
    readonly message: string;
    readonly retainedTokens?: number | undefined;
    readonly measurement?: "provider-reported" | "estimated" | undefined;
  };
  compacted: {
    readonly summary: string;
    readonly beforeTokens: number;
    readonly afterTokens: number;
  };
  "token-usage": {
    readonly afterCompactionId?: string | undefined;
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly totalTokens: number;
    readonly exact: boolean;
    readonly promptTokensKnown?: false | undefined;
    readonly promptTokensSource?: "provider-ratio" | undefined;
    readonly contextWindowTokens?: number | undefined;
    readonly cachedPromptTokens?: number | undefined;
    readonly cacheCreationTokens?: number | undefined;
    readonly uncachedPromptTokens?: number | undefined;
    readonly reasoningTokens?: number | undefined;
    readonly charges?: readonly UsageCharge[] | undefined;
    readonly model?: string | undefined;
    readonly provider?: ProviderId | undefined;
    readonly api?: string | undefined;
    readonly attempt?: ContextAttemptReference | undefined;
    readonly auxiliary?: true | undefined;
  };
  "turn-ended": { readonly finalAnswer: string; readonly steps: number; readonly generation?: GenerationMetrics | undefined; readonly tokens?: number | undefined; readonly turnEnd?: TurnEndSummary | undefined };
  "turn-aborted": { readonly reason?: string | undefined; readonly notice?: string | undefined; readonly generation?: GenerationMetrics | undefined; readonly tokens?: number | undefined };
  "turn-error": { readonly message: string; readonly generation?: GenerationMetrics | undefined; readonly tokens?: number | undefined };
  "goal-updated": GoalUpdate;
}

export type AppEventType = keyof AppEventPayloads;

export type TypedAppEvent<K extends AppEventType = AppEventType> =
  K extends AppEventType ? AppEvent<K, AppEventPayloads[K]> : never;

export type AnyAppEvent = TypedAppEvent;


const DELTA_TYPES: ReadonlySet<AppEventType> = new Set<AppEventType>([
  "assistant-delta",
  "thinking-delta",
  "compaction-delta",
]);

export function isDeltaEvent(type: AppEventType): boolean {
  return DELTA_TYPES.has(type);
}

export function isStructuralEvent(type: AppEventType): boolean {
  return !DELTA_TYPES.has(type);
}

import type { ContextAttemptReference, ContextSnapshotScope } from "../llm/context-snapshot.js";
import type { GenerationMeasurement, GenerationProgress } from "../llm/generation-metrics.js";
import type { DeferredReasoning } from "../llm/stream-events.js";
import type { SessionPlan } from "../store/plan.js";
import type { ProviderId, TokenUsage } from "../types.js";
import type { TurnOutcome } from "./turn-outcome.js";
import type { TurnEndSummary } from "./turn-end.js";

export type AgentEvent =
  | {
      type: "turn-start";
      prompt: string;
      displayPrompt?: string | null;
    }
  | { type: "model-submitted" }
  | { type: "user-steer"; text: string; displayPrompt?: string | null | undefined }
  | { type: "status"; text: string }
  | { type: "thinking-delta"; text: string; deferred?: DeferredReasoning | undefined }
  | { type: "thinking-block"; content: string }
  | { type: "assistant-delta"; text: string }
  | { type: "assistant-message"; text: string }
  | { type: "notice"; level: "info" | "warn"; text: string }
  | { type: "tool-call-pending"; id: string; name: string }
  | { type: "tool-call"; id: string; name: string; argsDisplay: string }
  | { type: "tool-start"; id: string }
  | { type: "foreground-shell"; toolEventId?: string | undefined; jobId?: string | undefined }
  | { type: "tool-output"; id: string; chunk: string; replace?: boolean }
  | {
      type: "tool-result";
      id: string;
      ok: boolean;
      exitCode?: number;
      runFailure?: boolean;
      summary: string;
      artifactPath?: string;
      fileChanges?: import("../tools/file-diff.js").FileChange[] | undefined;
    }
  | { type: "tool-blocked"; id: string; name: string; reason: string }
  | { type: "plan-update"; plan: SessionPlan }
  | { type: "plan-cleared"; sessionId: string }
  | {
      type: "confirm-request";
      id: string;
      kind: "tool" | "pentest" | "reset" | "continue" | "plan" | "switch";
      prompt: string;
    }
  | { type: "generation-progress"; metrics: GenerationProgress }
  | ({ type: "generation-completed" } & GenerationMeasurement)
  | { type: "turn-end"; outcome: TurnOutcome; finalAnswer: string; steps: number; turnEnd?: TurnEndSummary | undefined }
  | { type: "turn-aborted"; notice?: string | undefined }
  | { type: "turn-error"; message: string }
  | {
      type: "compaction-start";
      id: string;
      beforeTokens: number;
      measurement?: "provider-reported" | "estimated" | undefined;
    }
  | { type: "compaction-delta"; id: string; text: string; replace?: boolean | undefined }
  | {
      type: "compaction-completed";
      id: string;
      summary: string;
      beforeTokens: number;
      afterTokens?: number | undefined;
      measurement?: "provider-reported" | "estimated" | undefined;
      contextScope: Extract<
        ContextSnapshotScope,
        "message-history" | "assembled-request"
      >;
    }
  | {
      type: "compaction-failed";
      id: string;
      message: string;
      retainedTokens: number;
      measurement?: "provider-reported" | "estimated" | undefined;
    }
  | { type: "compacted"; summary: string; beforeTokens: number; afterTokens: number }
  | {
      type: "token-usage";
      usage: TokenUsage;
      model?: string | undefined;
      provider?: ProviderId | undefined;
      api?: string | undefined;
      attempt?: ContextAttemptReference | undefined;
      auxiliary?: true | undefined;
    };

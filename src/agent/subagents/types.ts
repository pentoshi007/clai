import type { ChatMessage, ProviderId, ReasoningPreference, ToolCall } from "../../types.js";
import type { RiskDecision } from "../../safety/classifier.js";
import type { EngagementPolicyEngine } from "../../safety/engagement-policy.js";
import type { FileGuard } from "../../tools/fs/file-versions.js";
import type { ClaimPorts } from "./claims.js";
import type { ChangeJournal } from "./change-journal.js";
import type { SubagentModelRoute } from "./model-chain.js";
import type { OperationUsageSnapshot } from "../../llm/operation-usage.js";
import type { Identity } from "../../identity.js";
import type { PromptOrigin } from "../../app/ports/prompt-origin.js";
import type { SecretPort } from "../../app/ports/secret-port.js";
import type { QuestionPort } from "../../app/ports/question-port.js";
import type { McpRuntime } from "../../mcp/runtime.js";
import type { AgentEvent } from "../events.js";
import type { DebriefPayload, HackerSubagentRole, ReviewQueuePriority, ReviewState, TargetScopeClaim } from "./hacker-types.js";

export type SubagentStatus = "running" | "stopping" | "paused" | "completed" | "partial" | "stopped" | "error";

export const SUBAGENT_CALL_LIMITS = Object.freeze({ research: 150, implement: 300 });
export const MAX_SUBAGENT_RUNTIME_MS = 2_147_483_647;
export const DEFAULT_SUBAGENT_CAPACITY = 6;
export const MAX_SUBAGENT_CAPACITY = 15;
export const MAX_SENT_MESSAGE_CHARS = 4_000;
export const MAX_SENT_CONTEXT_CHARS = 8_000;

export function subagentSessionId(run: { readonly parentSessionId: string; readonly id: string }): string {
  return `${run.parentSessionId}:subagent:${run.id}`;
}

export function validWorkerRuntime(ms: number): boolean {
  return Number.isSafeInteger(ms) && ms >= 1000 && ms <= MAX_SUBAGENT_RUNTIME_MS;
}

export interface SubagentPause {
  readonly status: "paused";
  readonly reason: "requested" | "time" | "idle" | "tool_calls" | "duplicate_reads" | "invalid_replies";
  readonly elapsedMs: number;
  readonly toolCalls: number;
  readonly recentCalls: readonly string[];
}

export interface SubagentEvent {
  readonly sequence: number;
  readonly kind: "assistant" | "tool" | "notice";
  readonly text: string;
  readonly timestamp: number;
}

export type SubagentMessageSource = "main" | "user" | "subagent";

export type SubagentMessagePriority = "urgent" | "normal";

export interface SubagentMessage {
  readonly id: string;
  readonly from: SubagentMessageSource;
  readonly text: string;
  readonly context?: string | undefined;
  readonly priority?: SubagentMessagePriority | undefined;
  readonly timestamp: number;
}

export interface SubagentMessageDraft {
  readonly text: string;
  readonly context?: string | undefined;
  readonly priority?: SubagentMessagePriority | undefined;
  readonly from?: Exclude<SubagentMessageSource, "subagent"> | undefined;
}

export interface SubagentActivity {
  readonly id: string;
  readonly attempt: number;
  readonly event: AgentEvent;
}

export type SubagentMode = "research" | "implement";

export type SubagentIntegrateAction = "apply" | "discard" | "rebase";

export type SubagentStrategy = "peer" | "tiered";

export interface SubagentWorkspace {
  readonly isolation: "worktree" | "shared";
  readonly source: string;
  readonly checkout: string;
  readonly cwd: string;
  readonly base?: string | undefined;
  readonly linked?: readonly string[] | undefined;
}

export interface SubagentFileChange {
  readonly path: string;
  readonly change: "added" | "modified" | "deleted";
  readonly additions?: number | undefined;
  readonly deletions?: number | undefined;
}

export interface SubagentIntegration {
  readonly status: "applied" | "held" | "conflict" | "discarded" | "none" | "direct" | "failed";
  readonly files: readonly SubagentFileChange[];
  readonly conflicts?: readonly string[] | undefined;
  readonly markers?: readonly string[] | undefined;
  readonly strays?: readonly string[] | undefined;
  readonly patch?: string | undefined;
  readonly patchTruncated?: boolean | undefined;
  readonly detail?: string | undefined;
}

export type SubagentToolAuthorizer = (call: ToolCall, decision: RiskDecision, origin?: PromptOrigin) => Promise<boolean>;

export interface HackerAssignmentFields {
  readonly role?: HackerSubagentRole | undefined;
  readonly targetDir?: string | undefined;
  readonly targetScope?: TargetScopeClaim | undefined;
  readonly requiredReferences?: readonly string[] | undefined;
  readonly parentFindingIds?: readonly string[] | undefined;
  readonly cleanRoom?: boolean | undefined;
  readonly debrief?: DebriefPayload | undefined;
  readonly reviewState?: ReviewState | undefined;
  readonly reviewPriority?: ReviewQueuePriority | undefined;
  readonly lintRetries?: number | undefined;
}

export interface SubagentAssignment extends HackerAssignmentFields {
  readonly title: string;
  readonly maxToolCalls?: number | undefined;
  readonly maxRuntimeMs?: number | undefined;
  readonly mode?: SubagentMode | undefined;
  readonly scope?: readonly string[] | undefined;
  readonly isolation?: "shared" | "worktree" | undefined;
  readonly fixedScope?: boolean | undefined;
  readonly sharedFiles?: readonly string[] | undefined;
  readonly prompt: string;
  readonly context?: string | undefined;
  readonly cwd: string;
  readonly provider: ProviderId;
  readonly model: string;
}

export interface SubagentRun extends SubagentAssignment {
  readonly inbox?: readonly SubagentMessage[] | undefined;
  readonly queuedAt?: number | undefined;
  readonly outbox?: readonly SubagentMessage[] | undefined;
  readonly activeProvider?: ProviderId | undefined;
  readonly activeModel?: string | undefined;
  readonly chosenRoute?: Readonly<SubagentModelRoute> | undefined;
  readonly chosenThinking?: Readonly<ReasoningPreference> | undefined;
  readonly contextLimitTokens?: number | undefined;
  readonly contextTokens?: number | undefined;
  readonly compaction?: {
    readonly attempt: number;
    readonly beforeTokens: number;
    readonly afterTokens: number;
    readonly summary: string;
    readonly duringTurn?: true;
  } | undefined;
  readonly id: string;
  readonly parentSessionId: string;
  readonly attempt: number;
  readonly status: SubagentStatus;
  readonly createdAt: number;
  readonly startedAt?: number | undefined;
  readonly updatedAt: number;
  readonly events: readonly SubagentEvent[];
  readonly toolActivity?: readonly string[] | undefined;
  readonly pause?: SubagentPause | undefined;
  readonly report?: string | undefined;
  readonly lastKnownSummary?: SubagentSummary | undefined;
  readonly resultAcknowledged?: boolean | undefined;
  readonly deliveredReportChars?: number | undefined;
  readonly error?: string | undefined;
  readonly recovery?: "exact" | "history" | "fresh" | undefined;
  readonly followup?: SubagentFollowup | undefined;
  readonly workspace?: SubagentWorkspace | undefined;
  readonly integration?: SubagentIntegration | undefined;
  readonly claims?: readonly string[] | undefined;
}

export interface SubagentSummary {
  readonly attempt: number;
  readonly status: "completed" | "partial";
  readonly report: string;
}

export interface SubagentFollowup {
  readonly prompt?: string | undefined;
  readonly context?: string | undefined;
  readonly from?: "user" | undefined;
}

export interface SubagentCheckpoint {
  readonly messages: readonly ChatMessage[];
  readonly identity?: Identity | undefined;
  readonly direction?: string | undefined;
  readonly nativeTools?: boolean | undefined;
  readonly route?: SubagentModelRoute | undefined;
  readonly reportReason?: string | undefined;
  readonly compactionToolReplies?: number | undefined;
  readonly finished?: boolean | undefined;
  readonly repeatedEvidence?: readonly [string, number][] | undefined;
  readonly research?: { readonly reads: readonly [string, string][]; readonly hits: readonly string[] } | undefined;
  readonly pendingFollowup?: SubagentFollowup | undefined;
  readonly pending?: {
    readonly calls: readonly ToolCall[];
    readonly native: boolean;
    readonly next: number;
  } | undefined;
  readonly readReferences?: readonly string[] | undefined;
  readonly responderClaimed?: readonly string[] | undefined;
}

export type SubagentLiveStep = "delta" | "commit" | "drop";

export interface SubagentWorkerInput {
  readonly run: SubagentRun;
  readonly identity?: Identity | undefined;
  readonly signal: AbortSignal;
  readonly followup?: SubagentFollowup | undefined;
  readonly checkpoint?: SubagentCheckpoint | undefined;
  readonly pause?: AbortSignal | undefined;
  readonly takeMessages?: (() => readonly SubagentMessage[]) | undefined;
  readonly sendToMain?: ((text: string, priority?: SubagentMessagePriority) => void) | undefined;
  readonly observe?: ((event: AgentEvent) => void) | undefined;
  readonly saveCheckpoint?: ((checkpoint: SubagentCheckpoint) => void) | undefined;
  readonly saveSummary?: ((report: string) => void) | undefined;
  readonly modelChain?: readonly SubagentModelRoute[] | undefined;
  readonly takeRoute?: (() => SubagentModelRoute | undefined) | undefined;
  readonly takeCompaction?: (() => boolean) | undefined;
  readonly chosenThinking?: (() => ReasoningPreference | undefined) | undefined;
  readonly mainThinking?: (() => { readonly provider: ProviderId; readonly model: string; readonly thinking?: ReasoningPreference | undefined } | undefined) | undefined;
  readonly noteRoute?: ((route: SubagentModelRoute) => void) | undefined;
  readonly contextLimitTokens?: (() => number | undefined) | undefined;
  readonly noteContextTokens?: ((tokens: number) => void) | undefined;
  readonly recordOperationUsage?: ((snapshot: OperationUsageSnapshot) => void) | undefined;
  readonly recordPromptCache?: ((observation: { readonly role?: string | undefined; readonly promptTokens?: number | undefined; readonly cacheReadTokens?: number | undefined; readonly hitRatio?: number | undefined }) => void) | undefined;
  readonly workspace?: SubagentWorkspace | undefined;
  readonly authorize?: SubagentToolAuthorizer | undefined;
  readonly siblings?: (() => readonly SubagentSibling[]) | undefined;
  readonly recordMutation?: ((path: string) => void) | undefined;
  readonly requestSecret?: SecretPort["request"] | undefined;
  readonly askUser?: QuestionPort["ask"] | undefined;
  readonly acquirePrompt?: ((signal?: AbortSignal) => Promise<() => void>) | undefined;
  readonly engagementPolicy?: EngagementPolicyEngine | undefined;
  readonly fileGuard?: FileGuard | undefined;
  readonly claims?: ClaimPorts | undefined;
  readonly journal?: ChangeJournal | undefined;
  readonly responderLeaseId?: string | undefined;
  readonly scopeContext?: string | undefined;
  readonly projectInstructions?: string | undefined;
  readonly supermanSkillBlock?: string | undefined;
  readonly supermanDir?: string | undefined;
  readonly supermanFile?: string | undefined;
  readonly mcp?: McpRuntime | undefined;
  readonly emit: (event: {
    kind: SubagentEvent["kind"];
    text: string;
    live?: SubagentLiveStep | undefined;
  }) => void;
}

export interface SubagentSibling {
  readonly id: string;
  readonly title: string;
  readonly mode: SubagentMode;
  readonly scope: readonly string[];
  readonly role?: HackerSubagentRole | undefined;
  readonly targetScope?: TargetScopeClaim | undefined;
}

export type SubagentWorker = (input: SubagentWorkerInput) => Promise<string | SubagentPause>;

export interface SubagentStore {
  load(parentSessionId: string): readonly SubagentRun[];
  save(run: SubagentRun): void;
  remove(parentSessionId: string): void;
  loadAttempts?(parentSessionId: string): readonly SubagentRun[];
  saveAttempt?(run: SubagentRun): void;
  appendActivity?(run: SubagentRun, events: readonly SubagentEvent[]): void;
  activityPath?(parentSessionId: string, id: string): string | undefined;
  patchPath?(parentSessionId: string, childId: string): string | undefined;
  journalDirectory?(parentSessionId: string, childId: string): string | undefined;
}

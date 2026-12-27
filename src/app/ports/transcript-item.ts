import type { SessionPlan } from "../../store/plan.js";
import type { FileChange } from "../../tools/file-diff.js";
import type { LineChangeTotals } from "../controllers/session-changes.js";
import type { GenerationMetrics } from "../../llm/generation-metrics.js";

export type ToolStatus = "running" | "ok" | "fail" | "blocked";

export interface UserItem {
  kind: "user";
  id: string;
  text: string;
  done: boolean;
}

export interface AssistantItem {
  kind: "assistant";
  id: string;
  text: string;
  streaming: boolean;
  done: boolean;
}

export interface ThinkingItem {
  kind: "thinking";
  id: string;
  content: string;
  done: boolean;
  privateReasoningTokens?: number | undefined;
  startedAt?: number | undefined;
  endedAt?: number | undefined;
}

export interface ToolItem {
  kind: "tool";
  id: string;
  name: string;
  argsDisplay: string;
  output: string;
  status: ToolStatus;
  exitCode?: number | undefined;
  summary?: string | undefined;
  artifactPath?: string | undefined;
  fileChanges?: readonly FileChange[] | undefined;
  done: boolean;
  timestamp?: number | undefined;
  endedAt?: number | undefined;
  durationMs?: number | undefined;
}

export interface NoticeItem {
  kind: "notice";
  id: string;
  level: "info" | "warn";
  text: string;
  tone?: "turn-end" | undefined;
  done: boolean;
}

export interface PlanItem {
  kind: "plan";
  id: string;
  plan: SessionPlan;
  done: boolean;
}

export interface CompactedItem {
  kind: "compacted";
  id: string;
  summary: string;
  originalItems: TranscriptItem[];
  done: boolean;
  streaming?: boolean | undefined;
  error?: string | undefined;
  beforeTokens?: number | undefined;
  afterTokens?: number | undefined;
  afterMeasurement?: "provider-exact" | "provider-ratio" | undefined;
  measurement?: "provider-reported" | "estimated" | undefined;
  startedAt?: number | undefined;
  endedAt?: number | undefined;
}

export interface TurnSummaryItem {
  kind: "turn-summary";
  id: string;
  durationMs: number;
  status: "completed" | "aborted" | "error";
  changes?: LineChangeTotals | undefined;
  generation?: GenerationMetrics | undefined;
  tokens?: number | undefined;
  timestamp?: number | undefined;
  done: boolean;
}

export type TranscriptItem =
  | UserItem
  | AssistantItem
  | ThinkingItem
  | ToolItem
  | NoticeItem
  | PlanItem
  | CompactedItem
  | TurnSummaryItem;

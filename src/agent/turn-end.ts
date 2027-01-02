import type { ChatMessage, Mode, ToolCall } from "../types.js";
import { isInternalChatMessage } from "../types.js";
import type { Identity } from "../identity.js";
import { hasLoadedSupermanSkill } from "./security-reminders.js";
import { looksLikePentestTask } from "./tool-call-parser.js";
import { resolveTurnEndReason, type TurnEndReason } from "./turn-end-reasons.js";

export { resolveTurnEndReason, TURN_END_REASONS, type TurnEndReason } from "./turn-end-reasons.js";
export const TURN_END_TOOL_NAME = "turn.end";
export const TURN_END_MAX_REMINDERS = 2;

const FOLLOWUP_REQUEST =
  /\b(?:write|draft|edit|update|polish|rewrite|format)\s+(?:up\s+)?(?:the\s+|a\s+|an\s+|my\s+|this\s+)?(?:submission\s+)?(?:report|write-?up|summary|submission|finding)s?\b|\b(?:cvss|severity|impact|payout)\s+(?:score|assessment|rating|estimate)\b|\b(?:summari[sz]e|recap)\b|\b(?:do\s+not|don't|dont|no\s+need\s+to)\s+(?:test|scan|exploit|attack|continue|go\s+further)\b/i;

const SCOPED_FINISH = /\bfollowup_on_existing_work\b|\breason\s*[:=]?\s*["']?4\b/i;

export const reportsScopedFinish = (answer: string): boolean => SCOPED_FINISH.test(answer);

export interface TurnEndSummary {
  readonly reason: TurnEndReason;
  readonly summary: string;
}

const SHORT_REASON_LABELS: Readonly<Record<TurnEndReason, string>> = {
  exhaustive_no_findings: "1 (exhaustive_no_findings)",
  exhaustive_all_found: "2 (exhaustive_all_found)",
  only_human_blockers: "3 (only_human_blockers)",
  followup_on_existing_work: "4 (followup_on_existing_work)",
};

const REASON_LABELS: Readonly<Record<TurnEndReason, string>> = {
  exhaustive_no_findings: "1 (exhaustive_no_findings): all in-scope surfaces tested with all techniques/research; no real-impact in-scope issue exists.",
  exhaustive_all_found: "2 (exhaustive_all_found): all in-scope surfaces and severities exhaustively tested; all discoverable vulnerabilities found (<2% chance missed).",
  only_human_blockers: "3 (only_human_blockers): 100% of self-testable in-scope surfaces/variations covered; only human-assistance blockers remain.",
  followup_on_existing_work: "4 (followup_on_existing_work): answered a question/report/confirmation/assistance request on existing work, or finished the specific task(s) the user explicitly requested without starting unrequested extra work.",
};

export const TURN_END_TOOL_OPTIONS_TEXT = [
  `1. exhaustive_no_findings (or "1") — all in-scope surfaces are fully tested within scope/rules with all applicable techniques, methods, variants, and research; finding any real-impact in-scope issue is impossible or does not exist, and nothing remains.`,
  `2. exhaustive_all_found (or "2") — all in-scope surfaces and applicable severity levels are exhaustively tested within scope/rules; all discoverable vulnerabilities are found and verified (<2% chance another researcher/agent finds one you missed), and nothing remains.`,
  `3. only_human_blockers (or "3") — 100% of self-testable in-scope surfaces and variations within scope/rules are covered; every remaining item strictly requires human assistance you cannot perform yourself.`,
  `4. followup_on_existing_work (or "4") — user asked a question, confirmation, CVSS/impact/payout assessment, report writing/editing, summary, or assistance on already existing work, OR explicitly asked for only specific task(s) (even when more testing could be done) and those requested task(s) are finished; no further unrequested work was asked.`,
].join("\n");

export const TURN_END_REMINDER_TEXT = [
  `You tried to stop without calling ${TURN_END_TOOL_NAME}. This gate enforces autonomy on active end-to-end security testing — NOT on questions, confirmations, report writing/edits, assistance on existing completed work, or turns explicitly scoped to specific task(s).`,
  `If the user only asked about/for help with existing work, explicitly asked to do only specific task(s) that are now finished (even if more testing could be done beyond what they asked), or a prior turn already closed with only_human_blockers and the user neither unblocked a prerequisite nor asked for new testing, do NOT start extra unrequested work or burn tokens on repetitive checks — send your answer together with ${TURN_END_TOOL_NAME}({"reason":"4","summary":"..."}).`,
  `Otherwise, if none of the 4 conditions below truly applies, continue active testing now with your next tool call. If one applies, emit your final response text TOGETHER with ${TURN_END_TOOL_NAME}({"reason":"...","summary":"..."}) in the same response:`,
  TURN_END_TOOL_OPTIONS_TEXT,
  "Only during active testing: if you found a new unescalated issue, try to escalate/chain it to higher real impact within scope/rules before documenting and moving on.",
].join("\n\n");

const TURN_END_RESULT_RE = /reason\s+([1-4])\s*\(([^)]+)\)(?::[^\n]*)?(?:\n([\s\S]*))?/;

function normalizePrompt(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function latestNonInternalUserIndex(messages: readonly ChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "user" && !isInternalChatMessage(message)) return index;
  }
  return -1;
}

function findToolResultOk(
  messages: readonly ChatMessage[],
  callId: string,
  start: number,
  end: number,
): boolean {
  for (let index = start; index < end; index += 1) {
    const message = messages[index]!;
    if (message.role === "tool" && message.toolCallId === callId) return message.ok !== false;
  }
  return false;
}

function acceptedTurnEndInMessage(
  message: ChatMessage,
  messages: readonly ChatMessage[],
  start: number,
  end: number,
): TurnEndReason | undefined {
  if (message.role !== "assistant" || !message.toolCalls?.length) return undefined;
  const call = message.toolCalls.find((entry) => entry.name === TURN_END_TOOL_NAME);
  if (!call) return undefined;
  const reason = resolveTurnEndReason(call.args.reason);
  if (!reason) return undefined;
  return findToolResultOk(messages, call.id, start, end) ? reason : undefined;
}

export function lastAcceptedTurnEndReason(
  messages: readonly ChatMessage[],
  beforeIndex = messages.length,
): TurnEndReason | undefined {
  for (let index = Math.min(beforeIndex, messages.length) - 1; index >= 0; index -= 1) {
    const reason = acceptedTurnEndInMessage(messages[index]!, messages, index + 1, beforeIndex);
    if (reason) return reason;
  }
  return undefined;
}

export function formatTurnEndNotice(turnEnd: { readonly reason: TurnEndReason; readonly summary?: string | undefined }): string {
  const label = SHORT_REASON_LABELS[turnEnd.reason];
  const summary = turnEnd.summary?.trim() ?? "";
  return summary ? `turn.end · ${label} — ${summary}` : `turn.end · ${label}`;
}

export function parseTurnEndFromSummary(text: string): TurnEndSummary | undefined {
  const match = TURN_END_RESULT_RE.exec(text);
  if (!match) return undefined;
  const reason = resolveTurnEndReason(match[2]) ?? resolveTurnEndReason(match[1]);
  if (!reason) return undefined;
  return { reason, summary: (match[3] ?? "").trim() };
}

function turnEndGateSuppressed(input: Parameters<typeof requiresHackerTurnEnd>[0]): boolean {
  if (input.identity !== "hacker" || input.isPlanMode || input.mode !== "agent") return true;
  return input.informationalQuery || input.idleOrSocialPrompt || input.narrowNmapOperation;
}

export function orchestrationTurnEndNote(
  reason: TurnEndReason,
  summary: {
    readonly activeReviewKey?: string | undefined;
    readonly queuedReviews: number;
    readonly liveChildren: number;
    readonly pendingPartitions: number;
    readonly unvalidatedFindings: number;
    readonly staleReports: number;
  } | undefined,
): string | undefined {
  if (!summary || reason === "followup_on_existing_work") return undefined;
  const remaining = [
    summary.activeReviewKey ? `active review ${summary.activeReviewKey}` : "",
    summary.queuedReviews > 0 ? `${summary.queuedReviews} queued report(s)` : "",
    summary.liveChildren > 0 ? `${summary.liveChildren} live child(ren)` : "",
    summary.pendingPartitions > 0 ? `${summary.pendingPartitions} pending partition(s)` : "",
    summary.unvalidatedFindings > 0 ? `${summary.unvalidatedFindings} unvalidated finding(s)` : "",
    summary.staleReports > 0 ? `${summary.staleReports} stale report(s)` : "",
  ].filter(Boolean);
  if (!remaining.length) return undefined;
  return `Note: remaining orchestration state (${remaining.join(", ")}) — confirm nothing important was missed.`;
}

function latestPromptContext(messages: readonly ChatMessage[], prompt: string | undefined) {
  const lastUserIndex = latestNonInternalUserIndex(messages);
  const lastUserText = lastUserIndex >= 0 ? normalizePrompt(messages[lastUserIndex]!.content) : "";
  const currentPrompt = normalizePrompt(prompt ?? lastUserText);
  const priorBoundary = lastUserIndex >= 0 && lastUserText === currentPrompt ? lastUserIndex : messages.length;
  return { currentPrompt, priorBoundary };
}

export function requiresHackerTurnEnd(input: {
  readonly identity: Identity;
  readonly isPlanMode: boolean;
  readonly mode?: Mode | undefined;
  readonly orchestrationActive?: boolean | undefined;
  readonly informationalQuery: boolean;
  readonly idleOrSocialPrompt: boolean;
  readonly narrowNmapOperation: boolean;
  readonly pentestLikeTurn: boolean;
  readonly pentestSession: boolean;
  readonly prompt?: string | undefined;
  readonly messages: readonly ChatMessage[];
}): boolean {
  if (turnEndGateSuppressed(input)) return false;
  const { currentPrompt, priorBoundary } = latestPromptContext(input.messages, input.prompt);
  if (FOLLOWUP_REQUEST.test(currentPrompt)) return false;
  if (lastAcceptedTurnEndReason(input.messages, priorBoundary) && !looksLikePentestTask(currentPrompt)) return false;
  return input.pentestLikeTurn || input.pentestSession || hasLoadedSupermanSkill(input.messages);
}

export function evaluateTurnEndCall(
  call: ToolCall,
  unreadResponderIds: readonly string[],
  orchestrationSummary?: Parameters<typeof orchestrationTurnEndNote>[1],
): { readonly ok: boolean; readonly output: string; readonly reason?: TurnEndReason; readonly summary?: string } {
  if (unreadResponderIds.length > 0) {
    return {
      ok: false,
      output: `Cannot call ${TURN_END_TOOL_NAME} while delivered Responder result(s) remain unread: ${unreadResponderIds.join(", ")}. Analyze them and call job.read first.`,
    };
  }
  const reason = resolveTurnEndReason(call.args.reason);
  if (!reason) {
    return {
      ok: false,
      output: `Invalid ${TURN_END_TOOL_NAME} reason. Pass one of these exact options (or "1"/"2"/"3"/"4") only when truly satisfied:\n${TURN_END_TOOL_OPTIONS_TEXT}`,
    };
  }
  const note = orchestrationTurnEndNote(reason, orchestrationSummary);
  const summary = typeof call.args.summary === "string" ? call.args.summary.trim() : "";
  const lines = [`Turn closed with reason ${REASON_LABELS[reason]}`, summary, note].filter(Boolean);
  return {
    ok: true,
    reason,
    ...(summary ? { summary } : {}),
    output: lines.join("\n"),
  };
}

export function readAcceptedTurnEnd(call: ToolCall, ok: boolean): TurnEndSummary | undefined {
  if (!ok || call.name !== TURN_END_TOOL_NAME) return undefined;
  const reason = resolveTurnEndReason(call.args.reason);
  if (!reason) return undefined;
  const summary = typeof call.args.summary === "string" ? call.args.summary.trim() : "";
  return { reason, summary };
}

export function turnEndFallbackText(accepted: TurnEndSummary): string {
  if (accepted.summary) return accepted.summary;
  if (accepted.reason === "followup_on_existing_work") return "The requested follow-up or scoped task is complete.";
  return `Assessment closed (${REASON_LABELS[accepted.reason]})`;
}

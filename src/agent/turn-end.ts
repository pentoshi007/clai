import type { ChatMessage, Mode, ToolCall } from "../types.js";
import type { Identity } from "../identity.js";
import { hasLoadedSupermanSkill } from "./security-reminders.js";

export const TURN_END_TOOL_NAME = "turn.end";
export const TURN_END_MAX_REMINDERS = 8;

export const TURN_END_REASONS = [
  "exhaustive_no_findings",
  "exhaustive_all_found",
  "only_human_blockers",
] as const;

export type TurnEndReason = (typeof TURN_END_REASONS)[number];

const REASON_ALIASES: Readonly<Record<string, TurnEndReason>> = {
  "1": "exhaustive_no_findings",
  "2": "exhaustive_all_found",
  "3": "only_human_blockers",
  exhaustive_no_findings: "exhaustive_no_findings",
  exhaustive_all_found: "exhaustive_all_found",
  only_human_blockers: "only_human_blockers",
};

const REASON_LABELS: Readonly<Record<TurnEndReason, string>> = {
  exhaustive_no_findings: "1 (exhaustive_no_findings): all in-scope surfaces tested with all techniques/research; no real-impact in-scope issue exists.",
  exhaustive_all_found: "2 (exhaustive_all_found): all in-scope surfaces and severities exhaustively tested; all discoverable vulnerabilities found (<2% chance missed).",
  only_human_blockers: "3 (only_human_blockers): 100% of self-testable in-scope surfaces/variations covered; only human-assistance blockers remain.",
};

export const TURN_END_TOOL_OPTIONS_TEXT = [
  `1. exhaustive_no_findings (or "1") — all in-scope surfaces are fully tested within scope/rules with all applicable techniques, methods, variants, and research; finding any real-impact in-scope issue is impossible or does not exist, and nothing remains.`,
  `2. exhaustive_all_found (or "2") — all in-scope surfaces and applicable severity levels are exhaustively tested within scope/rules; all discoverable vulnerabilities are found and verified (<2% chance another researcher/agent finds one you missed), and nothing remains.`,
  `3. only_human_blockers (or "3") — 100% of self-testable in-scope surfaces and variations within scope/rules are covered; every remaining item strictly requires human assistance you cannot perform yourself.`,
].join("\n");

export const TURN_END_REMINDER_TEXT = [
  `You tried to stop without calling ${TURN_END_TOOL_NAME}. You are an autonomous offensive-security agent — do not stop in between for checkpoints or ask whether to continue.`,
  `If none of the 3 conditions below truly applies, keep working now with your next tool call. If and only if one applies, emit your final response text TOGETHER with ${TURN_END_TOOL_NAME}({"reason":"...","summary":"..."}) in the same response (no extra round trip):`,
  TURN_END_TOOL_OPTIONS_TEXT,
  "If you found an issue, try to escalate/chain it to higher real impact within scope/rules (e.g. SQLi → RCE, PII → ATO/priv-esc). If escalation is impossible or exhausted, evaluate, document, leave it, and move to the next surface/task/target.",
].join("\n\n");

export function resolveTurnEndReason(raw: unknown): TurnEndReason | undefined {
  if (typeof raw === "number" && Number.isInteger(raw)) return REASON_ALIASES[String(raw)];
  if (typeof raw !== "string") return undefined;
  return REASON_ALIASES[raw.trim().toLowerCase()];
}

export function requiresHackerTurnEnd(input: {
  readonly identity: Identity;
  readonly isPlanMode: boolean;
  readonly mode?: Mode | undefined;
  readonly informationalQuery: boolean;
  readonly idleOrSocialPrompt: boolean;
  readonly narrowNmapOperation: boolean;
  readonly pentestLikeTurn: boolean;
  readonly pentestSession: boolean;
  readonly messages: readonly ChatMessage[];
}): boolean {
  if (input.identity !== "hacker") return false;
  if (input.isPlanMode || input.mode !== "agent") return false;
  if (input.informationalQuery || input.idleOrSocialPrompt || input.narrowNmapOperation) return false;
  return input.pentestLikeTurn || input.pentestSession || hasLoadedSupermanSkill(input.messages);
}

export function evaluateTurnEndCall(
  call: ToolCall,
  unreadResponderIds: readonly string[],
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
      output: `Invalid ${TURN_END_TOOL_NAME} reason. Pass one of these exact options (or "1"/"2"/"3") only when truly satisfied:\n${TURN_END_TOOL_OPTIONS_TEXT}`,
    };
  }
  const summary = typeof call.args.summary === "string" ? call.args.summary.trim() : "";
  return {
    ok: true,
    reason,
    ...(summary ? { summary } : {}),
    output: `Turn closed with reason ${REASON_LABELS[reason]}${summary ? `\n${summary}` : ""}`,
  };
}

export function readAcceptedTurnEnd(call: ToolCall, ok: boolean): { reason: TurnEndReason; summary: string } | undefined {
  if (!ok || call.name !== TURN_END_TOOL_NAME) return undefined;
  const reason = resolveTurnEndReason(call.args.reason);
  if (!reason) return undefined;
  const summary = typeof call.args.summary === "string" ? call.args.summary.trim() : "";
  return { reason, summary };
}

export function turnEndFallbackText(accepted: { reason: TurnEndReason; summary: string }): string {
  return accepted.summary || `Assessment closed (${REASON_LABELS[accepted.reason]})`;
}

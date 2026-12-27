import { hasSupermanInMemory } from "../skills/superman-auto.js";
import type { ChatMessage, Mode } from "../types.js";
import type { SessionPolicy } from "./session-policy.js";
import { isCompactionMemoryMessage } from "./compaction/memory-sections.js";
import { compactedSkills } from "./context/compaction-skills.js";
import { estimateMessageTokens } from "./request-accounting.js";
import type { Identity } from "../identity.js";

export const SECURITY_REMINDER_TOKEN_INTERVAL = 140_000;
export const SECURITY_REMINDER_TOAST = "reminder sent · security workflow";
export const SECURITY_REMINDER_PREFIX = "[security workflow reminder · ";

const INTERVAL_K = SECURITY_REMINDER_TOKEN_INTERVAL / 1_000;
const SECURITY_REMINDER_PATTERN = /^\[security workflow reminder · (\d+)k context\]/;
const SUPERMAN_SKILL_NAME = "clai-superman-skill";

export interface SecurityReminderState {
  lastBucket: number;
}

export interface SecurityReminderInput {
  readonly messages: ChatMessage[];
  readonly session: SessionPolicy;
  readonly isPlanMode: boolean;
  readonly mode?: Mode | undefined;
  readonly identity?: Identity | undefined;
  readonly pentestActive?: boolean | undefined;
  readonly idleOrSocialPrompt: boolean;
  readonly estimateTokens: (messages: readonly ChatMessage[]) => number;
  readonly measureTokens?: ((estimatedTokens: number) => number | undefined) | undefined;
  readonly effectiveSafeTokens?: number | undefined;
}

export function securityReminderBucket(tokens: number): number {
  if (!Number.isFinite(tokens) || tokens < SECURITY_REMINDER_TOKEN_INTERVAL) return 0;
  return Math.floor(tokens / SECURITY_REMINDER_TOKEN_INTERVAL);
}

export function isSecurityWorkflowReminderMessage(message: ChatMessage): boolean {
  return (
    message.role === "user" &&
    message.internal === true &&
    SECURITY_REMINDER_PATTERN.test(message.content)
  );
}

function parseSecurityReminderBucket(message: ChatMessage): number {
  if (!isSecurityWorkflowReminderMessage(message)) return 0;
  const match = SECURITY_REMINDER_PATTERN.exec(message.content);
  const tokensK = match ? Number.parseInt(match[1]!, 10) : 0;
  if (!Number.isSafeInteger(tokensK) || tokensK < INTERVAL_K || tokensK % INTERVAL_K !== 0) {
    return 0;
  }
  return tokensK / INTERVAL_K;
}

export function lastSecurityReminderBucket(messages: readonly ChatMessage[]): number {
  let highest = 0;
  for (const message of messages) {
    if (isCompactionMemoryMessage(message)) {
      highest = 0;
      continue;
    }
    const bucket = parseSecurityReminderBucket(message);
    if (bucket > highest) highest = bucket;
  }
  return highest;
}

export function resetSecurityReminderState(session: SessionPolicy, afterTokens: number): void {
  session.securityReminder = { lastBucket: securityReminderBucket(afterTokens) };
}

export function hasLoadedSupermanSkill(messages: readonly ChatMessage[]): boolean {
  return (
    hasSupermanInMemory(messages) ||
    compactedSkills(messages, "hacker").some((skill) => skill.name === SUPERMAN_SKILL_NAME)
  );
}

export function securityWorkflowReminderText(bucket: number): string {
  const label = `${bucket * INTERVAL_K}k`;
  return (
    `${SECURITY_REMINDER_PREFIX}${label} context] ` +
    `Periodic security workflow check (not a context limit; ignore items already done or not applicable here): ` +
    `(1) Recon to saturation FIRST — enumerate every in-scope target/surface within scope/rules into surfaces/ before testing; do NOT send vulnerability probes during recon. ` +
    `(2) Before testing ANY surface (or new vulnerability class/surface found mid-testing), classify the surface type and ALL possible vulnerability classes that can attach to it, and fs.read the FULL relevant/related ${SUPERMAN_SKILL_NAME}/references/*.md resources FIRST (for that surface and consecutive same-type surfaces); record them in surfaces/S-*.md. ` +
    `(3) If context was compacted and you lack the full content of references for the surface you are currently testing or about to start, fs.read those full active-surface references again now (never re-read guides for completed surfaces). ` +
    `Check ledger/frontier/dead-ends/capabilities and escalate confirmed findings within scope.`
  );
}

function isEligibleTurn(input: SecurityReminderInput): boolean {
  if (input.identity === "developer") return false;
  if (input.isPlanMode || input.mode === "ask" || input.idleOrSocialPrompt) return false;
  if (input.effectiveSafeTokens === undefined) return true;
  return input.effectiveSafeTokens >= SECURITY_REMINDER_TOKEN_INTERVAL;
}

function canFitReminder(
  currentTokens: number,
  estimatedTokens: number,
  reminderTokens: number,
  measureTokens: SecurityReminderInput["measureTokens"],
  effectiveSafeTokens: number | undefined,
): boolean {
  if (effectiveSafeTokens === undefined) return true;
  const projected = measureTokens?.(estimatedTokens + reminderTokens) ?? currentTokens + reminderTokens;
  return projected <= effectiveSafeTokens;
}

export function maybeAppendSecurityReminder(
  input: SecurityReminderInput,
): { reminded: boolean; bucket?: number } {
  if (!isEligibleTurn(input)) return { reminded: false };
  const estimatedTokens = input.estimateTokens(input.messages);
  const currentTokens = input.measureTokens?.(estimatedTokens) ?? estimatedTokens;
  const bucket = securityReminderBucket(currentTokens);
  if (bucket === 0) return { reminded: false };
  const state = (input.session.securityReminder ??= {
    lastBucket: lastSecurityReminderBucket(input.messages),
  });
  if (bucket <= state.lastBucket || (!input.pentestActive && !hasLoadedSupermanSkill(input.messages))) {
    return { reminded: false };
  }
  const message: ChatMessage = {
    role: "user",
    internal: true,
    content: securityWorkflowReminderText(bucket),
  };
  const reminderTokens = estimateMessageTokens(message);
  if (!canFitReminder(currentTokens, estimatedTokens, reminderTokens, input.measureTokens, input.effectiveSafeTokens)) {
    return { reminded: false };
  }
  input.messages.push(message);
  state.lastBucket = bucket;
  return { reminded: true, bucket };
}

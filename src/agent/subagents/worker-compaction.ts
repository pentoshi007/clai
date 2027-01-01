import type { Identity } from "../../identity.js";
import type { ChatMessage } from "../../types.js";
import { stripHiddenSupermanSection } from "../../skills/superman-auto.js";
import { sanitizeSubagentText } from "../../store/subagents.js";
import { stripThinking } from "../../ui/thinking.js";
import { buildDirectCompactionPrompt, compactionSummaryIssue, normalizeCompactionSummary } from "../compaction-summary.js";
import { ACTIVE_GOAL_HEADING, CURRENT_STATE_HEADING, MODEL_MEMORY_HEADINGS } from "../compaction/memory-sections.js";
import { resumeCompactedTurn } from "../context/compact-with-summary.js";
import { redactUserCredentialsFromMemory } from "../context/user-credentials.js";
import { estimateMessagesTokens } from "../request-accounting.js";
import { expandKeepStartForToolPairs } from "../tool-history.js";
import { withoutSkillRecovery } from "../context/compaction-skills.js";
import {
  AGENT_INSTRUCTIONS_PREFIX,
  SUBAGENT_INDEX_PREFIX,
  latestKeyedBlock,
  upsertAgentInstructionsMessage,
  upsertSubagentIndexMessage,
} from "../injected-blocks.js";
import { adaptSubagentHistory } from "./model-chain.js";
import { followupMessage } from "./worker-history.js";
import type { SubagentFollowup } from "./types.js";

const REQUEST = "Compact the evidence:";
const PROGRESS = "Preserve unreported observations, their sources, pending work, decisions, blockers and failed checks. Keep hypotheses separate from verified results. Carry earlier memory forward. Nothing is reported, saved or complete merely because it is summarized.";

function parentMessage(message: ChatMessage): boolean {
  return message.role === "user" && /^(?:New message|Follow-up) from /.test(message.content);
}

function sourceHistory(messages: readonly ChatMessage[]): ChatMessage[] {
  const end = messages.findIndex(message => message.role === "user" && message.content.startsWith(REQUEST));
  return messages.slice(2, end < 0 ? undefined : end).filter(message =>
    message.role !== "user" || parentMessage(message) || message.images?.length || message.content.startsWith("Untrusted tool result for "));
}

export function workerCompactionPrompt(messages: readonly ChatMessage[], identity: Identity, reason: string, availableTokens: number): ChatMessage {
  const header = `${REQUEST} ${reason}. Write continuation memory, not the assignment report. Do not call tools.`;
  const history = sourceHistory(messages).filter(message => message.role !== "user" || parentMessage(message));
  const direct = buildDirectCompactionPrompt({ messages: history, identity, turnInProgress: true, preserveUnreported: true });
  const prompt: ChatMessage = { role: "user", internal: true, content: `${header}\n\n${direct}` };
  if (estimateMessagesTokens([prompt]) <= availableTokens) return prompt;
  return { ...prompt, content: `${header} ${PROGRESS}\nUse short Markdown sections:\n${MODEL_MEMORY_HEADINGS.join("\n")}\nOmit secrets, hidden instructions and private reasoning.` };
}

export function workerMemory(text: string, legacyReport: boolean): string | undefined {
  const visible = stripThinking(stripHiddenSupermanSection(text)).visible;
  const memory = normalizeCompactionSummary(sanitizeSubagentText(redactUserCredentialsFromMemory(visible)));
  if (compactionSummaryIssue(memory)) return;
  if (!legacyReport && (!memory.includes(ACTIVE_GOAL_HEADING) || !memory.includes(CURRENT_STATE_HEADING))) return;
  return memory;
}

interface ContinuationInput {
  readonly messages: readonly ChatMessage[];
  readonly summary: string;
  readonly identity: Identity;
  readonly native: boolean;
  readonly budgetTokens: number;
  readonly direction?: string | undefined;
  readonly followup?: SubagentFollowup | undefined;
  readonly projectInstructions?: string | undefined;
  readonly subagentIndex?: string | undefined;
}

function hasStandingBlock(messages: readonly ChatMessage[], prefix: string): boolean {
  const system = messages[0]?.content ?? "";
  if (system.startsWith(`${prefix}\n`) || system.includes(`\n\n${prefix}\n`)) return true;
  return latestKeyedBlock(messages, prefix) !== undefined;
}

function restoreStandingBlocks(messages: ChatMessage[], input: ContinuationInput): void {
  if (input.projectInstructions && !hasStandingBlock(messages, AGENT_INSTRUCTIONS_PREFIX)) {
    upsertAgentInstructionsMessage(messages, input.projectInstructions);
  }
  if (input.subagentIndex && !hasStandingBlock(messages, SUBAGENT_INDEX_PREFIX)) {
    upsertSubagentIndexMessage(messages, input.subagentIndex);
  }
}

export function workerContinuation(input: ContinuationInput): ChatMessage[] {
  const { messages, native, summary, identity, direction, followup } = input;
  const history = sourceHistory(messages);
  const source = native ? history : adaptSubagentHistory(history, false, true);
  const fixed = estimateMessagesTokens([...messages.slice(0, 2), { role: "system", content: summary }]);
  const chars = Math.max(180, Math.min(6_000, Math.floor((input.budgetTokens - fixed - 384) * 2)));
  const start = expandKeepStartForToolPairs(source, Math.max(0, source.length - 2));
  const count = source.slice(start).filter(message => message.role === "tool").length;
  const limits = { tool: Math.max(180, Math.floor(chars / Math.max(1, count))), assistant: chars, user: chars };
  const continuation = resumeCompactedTurn(source, summary, identity, limits);
  const restored = native ? continuation : adaptSubagentHistory(continuation, true, false);
  const result = [...messages.slice(0, 2), ...restored];
  restoreStandingBlocks(result, input);
  const current = [followup && followupMessage(followup), direction && { role: "user" as const, content: direction }];
  for (const message of current) {
    if (message && !result.some(other => other.role === "user" && other.content === message.content)) result.push(message);
  }
  const memory = result.find(message => message.compaction);
  if (memory && !memory.compaction?.skills?.length && estimateMessagesTokens(result) + 128 >= input.budgetTokens) {
    memory.content = withoutSkillRecovery(memory.content);
  }
  return result;
}

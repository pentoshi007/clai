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

export function restoreStandingBlocks(messages: ChatMessage[], instructions: string | undefined, index: string | undefined): void {
  const system = messages[0]?.content ?? "";
  if (!instructions || !system.includes(instructions) || latestKeyedBlock(messages, AGENT_INSTRUCTIONS_PREFIX)) {
    upsertAgentInstructionsMessage(messages, instructions);
  }
  if (!index || !system.includes(index) || latestKeyedBlock(messages, SUBAGENT_INDEX_PREFIX)) {
    upsertSubagentIndexMessage(messages, index);
  }
}

function isStandingBlock(message: ChatMessage): boolean {
  return message.role === "system" && (message.content.startsWith(AGENT_INSTRUCTIONS_PREFIX) || message.content.startsWith(SUBAGENT_INDEX_PREFIX));
}

function continuationPrefix(input: ContinuationInput): ChatMessage[] {
  const prefix = input.messages.slice(0, 2);
  const instructions = "projectInstructions" in input ? input.projectInstructions : latestKeyedBlock(input.messages, AGENT_INSTRUCTIONS_PREFIX);
  const index = "subagentIndex" in input ? input.subagentIndex : latestKeyedBlock(input.messages, SUBAGENT_INDEX_PREFIX);
  restoreStandingBlocks(prefix, instructions, index);
  return prefix;
}

function restoreParentMessages(messages: ChatMessage[], { followup, direction }: ContinuationInput): void {
  const current = [followup && followupMessage(followup), direction && { role: "user" as const, content: direction }];
  for (const message of current) {
    if (message && !messages.some(other => other.role === "user" && other.content === message.content)) messages.push(message);
  }
}

export function workerContinuation(input: ContinuationInput): ChatMessage[] {
  const { messages, native, summary, identity } = input;
  const prefix = continuationPrefix(input);
  const history = sourceHistory(messages).filter(message => !isStandingBlock(message));
  const source = native ? history : adaptSubagentHistory(history, false, true);
  const fixed = estimateMessagesTokens([...prefix, { role: "system", content: summary }]);
  const chars = Math.max(180, Math.min(6_000, Math.floor((input.budgetTokens - fixed - 384) * 2)));
  const start = expandKeepStartForToolPairs(source, Math.max(0, source.length - 2));
  const count = source.slice(start).filter(message => message.role === "tool").length;
  const limits = { tool: Math.max(180, Math.floor(chars / Math.max(1, count))), assistant: chars, user: chars };
  const continuation = resumeCompactedTurn(source, summary, identity, limits);
  const restored = native ? continuation : adaptSubagentHistory(continuation, true, false);
  const result = [...prefix, ...restored];
  restoreParentMessages(result, input);
  const memory = result.find(message => message.compaction);
  if (memory && !memory.compaction?.skills?.length && estimateMessagesTokens(result) + 128 >= input.budgetTokens) {
    memory.content = withoutSkillRecovery(memory.content);
  }
  return result;
}

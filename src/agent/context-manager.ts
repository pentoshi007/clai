import type { ChatMessage } from "../types.js";
import { stripThinking } from "../ui/thinking.js";
import {
  hasReasoningMarker,
  stripReasoningMarkers,
} from "../llm/reasoning-marker.js";
import {
  expandKeepStartForToolPairs,
  hasOrphanToolMessages,
  projectToolHistory,
} from "./tool-history.js";
import { isResponderResultLedgerMessage } from "./responder-context.js";
import { restoreToolResultReferences } from "./reliability-policy.js";
import { AGENT_INSTRUCTIONS_PREFIX, SUBAGENT_INDEX_PREFIX, latestKeyedBlock, upsertAgentInstructionsMessage, upsertSubagentIndexMessage } from "./injected-blocks.js";
import { latestUserMessage } from "./context/latest-user-message.js";
import { attachSupermanSkillToMemory, stripHiddenSupermanSection } from "../skills/superman-auto.js";
import { compactedMcpTools, renderMcpContinuity, restoreMcpCatalog, usedMcpHistory } from "./context/compaction-mcp.js";
import { compactionHistoryStart, retainedContinuation, trimContinuation } from "./context/compaction-continuation.js";
import { hasCompletedConversationTurn, recentUserPrompts, renderRecentUserPrompts, withoutRecentUserPrompts } from "./context/compaction-recent-history.js";
import { carriedUserInstructions, renderUserInstructions, withoutUserInstructionSection } from "./context/compaction-user-instructions.js";
import { activeSkillMessages, compactedSkills, renderSkillRecovery, withoutSkillRecovery } from "./context/compaction-skills.js";
import {
  estimateImageTokens,
  estimateMessagesTokens,
  estimateTextTokens as estimateTokens,
} from "./request-accounting.js";
import { CompactOptions, DEFAULT_KEEP_RECENT, MECHANICAL_MEMORY_PREFIX, isCompactionMemoryMessage } from "./context/compact-with-summary.js";
export { COMPACTION_MEMORY_PREFIX, PLAN_IMPLEMENT_MEMORY_PREFIX, POST_COMPACT_SOFT_UPPER_BAND_TOKENS, compactMessagesWithSummary, compactionMemoryPrefixForPurpose } from "./context/compact-with-summary.js";
export { MECHANICAL_MEMORY_PREFIX, isCompactionMemoryMessage };
export type { CompactOptions, CompactResult, CompactionStrategy, CompactionSummaryStage } from "./context/compact-with-summary.js";

export { estimateImageTokens, estimateMessagesTokens, estimateTokens };

export const POST_COMPACT_SOFT_GUIDANCE_TOKENS = 16_000;

export const AUTO_COMPACT_STUB_MIN_CHARS = 120;
export const AUTO_COMPACT_STUB_BEFORE_TOKENS = 20_000;

const DEFAULT_BUDGET_TOKENS = 32_000;

function assistantVisibleOnly(message: ChatMessage): ChatMessage {
  if (message.role !== "assistant") return message;
  if (
    !hasReasoningMarker(message.content) &&
    !/^\s*<think(?:ing)?\b/i.test(message.content)
  ) {
    return message;
  }
  const visible = stripThinking(message.content).visible;
  return {
    ...message,
    content: visible || stripReasoningMarkers(message.content),
  };
}

function earlierTurnNotes(middle: ChatMessage[]): string {
  const bullets: string[] = [];
  for (const raw of middle) {
    const msg = assistantVisibleOnly(raw);
    if (isCompactionMemoryMessage(msg)) {
      const carried = earlierMemoryBody(msg.content);
      if (carried) bullets.push(`- earlier memory:\n${carried}`);
      continue;
    }
    const line = oneLine(msg.content, 200);
    if (msg.role === "user") bullets.push(`- user asked: ${line}`);
    if (msg.role === "tool") bullets.push(`- tool result: ${line}`);
    if (msg.role !== "assistant") continue;
    if (line) bullets.push(`- assistant: ${line}`);
    if (msg.toolCalls?.length) bullets.push(`- assistant tools: ${msg.toolCalls.map(t => t.name).join(", ")}`);
  }
  return bullets.join("\n");
}

function mechanicalMemory(messages: ChatMessage[], middle: ChatMessage[], retained: ReadonlySet<ChatMessage>, skills: ReturnType<typeof compactedSkills>, identity?: import("../identity.js").Identity): ChatMessage {
  const userInstructions = carriedUserInstructions(messages);
  const prompts = recentUserPrompts(messages);
  const live = hasCompletedConversationTurn(messages) ? undefined : latestUserMessage(messages);
  const quoted = new Set(prompts.map(prompt => prompt.message));
  const notes = earlierTurnNotes(middle.filter(message => !quoted.has(message)));
  const sections = [renderUserInstructions(userInstructions), notes, renderMcpContinuity(usedMcpHistory(messages)), renderSkillRecovery(skills, identity), renderRecentUserPrompts(prompts, live, retained)];
  return {
    role: "system",
    content: `${MECHANICAL_MEMORY_PREFIX} to fit the context budget. Full artifacts (when produced) are saved on disk and can be expanded with /output.\n\n${sections.filter(Boolean).join("\n\n")}`,
    compaction: {
      recentUserPrompts: prompts.filter(prompt => !prompt.message || !retained.has(prompt.message))
        .map(({ content, truncated }) => ({ content, ...(truncated ? { truncated } : {}) })),
      userInstructions,
      ...compactedMcpTools(messages),
      ...(skills.length ? { skills } : {}),
    },
  };
}

export function compactMessages(messages: ChatMessage[], options: CompactOptions = {}): ChatMessage[] {
  messages = projectToolHistory(messages).messages;
  const budget = options.budgetTokens ?? DEFAULT_BUDGET_TOKENS;
  const keepRecent = Math.max(2, options.keepRecent ?? DEFAULT_KEEP_RECENT);
  if (messages.length <= keepRecent + 1 || estimateMessagesTokens(messages) <= budget) return messages;
  const start = compactionHistoryStart(messages);
  const tailStart = expandKeepStartForToolPairs(messages, Math.max(start, messages.length - keepRecent));
  const latestUser = latestUserMessage(messages);
  const skills = compactedSkills(messages, options.identity);
  const active = activeSkillMessages(messages, hasCompletedConversationTurn(messages) ? undefined : latestUser);
  if (latestUser) active.add(latestUser);
  const middle = messages.slice(start, tailStart).filter(message => !active.has(message));
  if (!middle.length && !latestUser) return messages;
  const retained = retainedContinuation(messages, tailStart, active);
  const memo = mechanicalMemory(messages, middle, new Set(retained), skills, options.identity);
  const ledger = [...messages].reverse().find(isResponderResultLedgerMessage);
  const tail = trimContinuation(retained, active, new Set(), { tool: 6_000, assistant: 8_000, user: 8_000 });
  const compacted = [...messages.slice(0, start), memo, ...(ledger ? [ledger] : []), ...tail];
  restoreToolResultReferences(messages, compacted);
  restoreMcpCatalog(messages, compacted);
  upsertAgentInstructionsMessage(compacted, latestKeyedBlock(messages, AGENT_INSTRUCTIONS_PREFIX));
  upsertSubagentIndexMessage(compacted, latestKeyedBlock(messages, SUBAGENT_INDEX_PREFIX));
  if (options.identity === "hacker") {
    attachSupermanSkillToMemory(compacted, options.supermanSkillBlock);
  }
  return compacted;
}

export function shouldApplyAutoCompact(input: {
  summarized: boolean;
  summaryBody: string;
  beforeTokens: number;
  afterTokens: number;
  afterMessages: readonly ChatMessage[];
}): boolean {
  if (!input.summarized) return false;
  if (input.afterTokens >= input.beforeTokens) return false;
  if (hasOrphanToolMessages([...input.afterMessages])) return false;
  const body = withoutSkillRecovery(withoutRecentUserPrompts(stripHiddenSupermanSection(input.summaryBody)));
  if (!body) return false;
  if (
    input.beforeTokens >= AUTO_COMPACT_STUB_BEFORE_TOKENS &&
    body.length < AUTO_COMPACT_STUB_MIN_CHARS
  ) {
    return false;
  }
  return true;
}

const EARLIER_MEMORY_CHAR_BUDGET = 12_000;

function earlierMemoryBody(content: string): string {
  const body = withoutSkillRecovery(withoutUserInstructionSection(withoutRecentUserPrompts(stripHiddenSupermanSection(content).replace(/^[^\n]*\n+/, "")))).trim();
  if (body.length <= EARLIER_MEMORY_CHAR_BUDGET) return body;
  return `${body.slice(0, EARLIER_MEMORY_CHAR_BUDGET - 1)}…`;
}

function oneLine(text: string, maxChars: number): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 1)}…`;
}

import { AGENT_INSTRUCTIONS_PREFIX } from "../../instructions/load.js";
import { redactSecrets } from "../../llm/provider.js";
import { compactionSourcePrefixEnd, fitVisibleContinuation } from "./compaction-source-prefix.js";
import {
  compactExcerpt,
  compactionHistoryStart,
  POST_COMPACT_SOFT_UPPER_BAND_TOKENS,
  retainedContinuation,
  staleCompactionBlock,
  trimContinuation,
} from "./compaction-continuation.js";
import { latestUserMessage } from "./latest-user-message.js";
import { attachSupermanSkillToMemory, stripHiddenSupermanSection } from "../../skills/superman-auto.js";
import { compactedMcpTools, renderMcpContinuity, restoreMcpCatalog, usedMcpHistory } from "./compaction-mcp.js";
import {
  hasCompletedConversationTurn,
  recentUserPrompts,
  renderRecentUserPrompts,
  withoutRecentUserPrompts,
} from "./compaction-recent-history.js";
import { reconcileCompactionUserInstructions } from "./compaction-user-instructions.js";
import { activeSkillMessages, compactedSkills, renderSkillRecovery, withoutSkillRecovery } from "./compaction-skills.js";
import { isSecurityWorkflowReminderMessage } from "../security-reminders.js";
import { redactUserCredentialsFromMemory } from "./user-credentials.js";
import {
  canonicalMemoryLayout,
  COMPACTION_MEMORY_PREFIX,
  isCompactionMemoryMessage,
  MECHANICAL_MEMORY_PREFIX,
  PLAN_IMPLEMENT_MEMORY_PREFIX,
} from "../compaction/memory-sections.js";
import type { ChatMessage } from "../../types.js";
import type { Identity } from "../../identity.js";
import { stripThinking } from "../../ui/thinking.js";
import {
  assertUsableCompactionSummary,
  buildCompactionChunkPrompt,
  buildCompactionReducePrompt,
  buildCompactionUserPrompt,
  chunkTranscriptForCompaction,
  compactionSituation,
  COMPACTION_CHUNK_CHAR_BUDGET,
  COMPACTION_MAP_MAX_COMPLETION_TOKENS,
  COMPACTION_MAX_COMPLETION_TOKENS,
  compactionSystemPrompt,
  normalizeCompactionSummary,
} from "../compaction-summary.js";
import { DURABLE_ENVELOPE_PREFIX } from "../durable-envelope.js";
import { SUBAGENT_INDEX_PREFIX, latestKeyedBlock, upsertAgentInstructionsMessage, upsertSubagentIndexMessage } from "../injected-blocks.js";
import { estimateMessagesTokens } from "../request-accounting.js";
import { CompactionOverLimitError } from "../compaction/summary-request.js";
import { restoreToolResultReferences } from "../reliability-policy.js";
import { isResponderResultLedgerMessage, RESPONDER_RESULT_LEDGER_PREFIX } from "../responder-context.js";
import {
  collapseOversizedToolHistory,
  expandKeepStartForToolPairs,
  hasOrphanToolMessages,
  projectToolHistory,
} from "../tool-history.js";

export { POST_COMPACT_SOFT_UPPER_BAND_TOKENS };

type TailPreferMax = { tool: number; assistant: number; user: number };

const TAIL_SOFT_TIERS: readonly TailPreferMax[] = [
  { tool: 6_000, assistant: 8_000, user: 8_000 },
  { tool: 4_000, assistant: 5_000, user: 6_000 },
  { tool: 2_500, assistant: 3_500, user: 4_000 },
];

export interface CompactOptions {
  budgetTokens?: number | undefined;
  keepRecent?: number | undefined;
  singlePassInputBudgetTokens?: number | undefined;
  purpose?: "default" | "plan-implement" | undefined;
  durableEnvelope?: string | undefined;
  singleAdmission?: boolean | undefined;
  forceDirectSinglePass?: boolean | undefined;
  forcePrefixSlice?: boolean | undefined;
  preserveActiveTurn?: boolean | undefined;
  identity?: Identity | undefined;
  orchestration?: boolean | undefined;
  supermanSkillBlock?: string | undefined;
}

export type CompactionStrategy =
  | "direct"
  | "single"
  | "emergency_prefix_slice"
  | "map_reduce";

export interface CompactResult {
  messages: ChatMessage[];
  before: number;
  after: number;
  beforeTokens: number;
  afterTokens: number;
  summarized: boolean;
  strategy?: CompactionStrategy | undefined;
}

export const DEFAULT_KEEP_RECENT = 2;

export {
  COMPACTION_MEMORY_PREFIX,
  isCompactionMemoryMessage,
  MECHANICAL_MEMORY_PREFIX,
  PLAN_IMPLEMENT_MEMORY_PREFIX,
};

export function compactionMemoryPrefixForPurpose(
  purpose?: "default" | "plan-implement" | undefined,
): string {
  return purpose === "plan-implement"
    ? PLAN_IMPLEMENT_MEMORY_PREFIX
    : COMPACTION_MEMORY_PREFIX;
}

export interface CompactionSummaryStage {
  readonly phase: "single" | "map" | "reduce";
  readonly index?: number | undefined;
  readonly total?: number | undefined;
  readonly sourceMessages?: readonly ChatMessage[] | undefined;
}

type Summarize = (prompt: string, stage?: CompactionSummaryStage) => Promise<string>;
type Summary = { text: string; strategy: CompactionStrategy; retainedStart: number };

function historyBounds(messages: ChatMessage[], options: CompactOptions) {
  const completed = !options.preserveActiveTurn && hasCompletedConversationTurn(messages);
  const start = compactionHistoryStart(messages);
  let end = messages.length;
  while (end > start && messages[end - 1]?.role === "system") end--;
  const recent = Math.max(2, options.keepRecent ?? DEFAULT_KEEP_RECENT);
  let tailStart = completed ? messages.length : expandKeepStartForToolPairs(messages, Math.max(start, end - recent));
  if (tailStart === start && options.budgetTokens === 0 && messages.length >= start + 2) {
    tailStart = expandKeepStartForToolPairs(messages, messages.length - 1);
  }
  return { start, tailStart, completed };
}

function summarySource(messages: ChatMessage[], options: CompactOptions, visual: string) {
  const bounds = historyBounds(messages, options);
  const situation = compactionSituation(messages, { turnInProgress: !bounds.completed });
  const budget = Math.max(0, options.singlePassInputBudgetTokens ?? 0);
  const prompt = {
    situation,
    durableState: options.durableEnvelope?.trim() || undefined,
    purpose: options.purpose,
    identity: options.identity,
    ...(options.orchestration ? { orchestration: true } : {}),
  };
  return { ...bounds, messages, options, budget, prompt, visual };
}

type Source = ReturnType<typeof summarySource>;

async function summarizeConversation(source: Source, summarize: Summarize): Promise<Summary | undefined> {
  const { messages, options, start, tailStart, budget, prompt } = source;
  if (source.visual) return undefined;
  const direct = buildCompactionUserPrompt({ ...prompt, source: { kind: "conversation" } });
  const fits = options.forceDirectSinglePass || estimateMessagesTokens([...messages, { role: "user", content: direct }]) <= budget;
  if (!options.forcePrefixSlice && fits) {
    const text = await summarize(direct, { phase: "single", sourceMessages: messages });
    return { text, strategy: "direct", retainedStart: tailStart };
  }
  if (!options.singleAdmission) return undefined;
  const slice = buildCompactionUserPrompt({ ...prompt, source: { kind: "conversation" }, partialSource: true });
  const budgetTokens = budget - Math.max(64, Math.ceil(budget * 0.01));
  const end = compactionSourcePrefixEnd({ messages, start, tailStart, prompt: slice, budgetTokens });
  if (end === undefined) return undefined;
  if (estimateMessagesTokens(messages.slice(end, tailStart)) > POST_COMPACT_SOFT_UPPER_BAND_TOKENS) {
    const full = fitVisibleContinuation(messages, end, budgetTokens, text =>
      buildCompactionUserPrompt({ ...prompt, source: { kind: "continuation", text } }));
    if (full) {
      const text = await summarize(full.prompt, { phase: "single", sourceMessages: full.sourceMessages });
      return { text, strategy: "single", retainedStart: tailStart };
    }
  }
  const text = await summarize(slice, { phase: "single", sourceMessages: messages.slice(0, end) });
  return { text, strategy: "emergency_prefix_slice", retainedStart: end };
}

function transcriptRecord(message: ChatMessage) {
  const raw = isCompactionMemoryMessage(message) ? stripHiddenSupermanSection(message.content) : message.content;
  const content = redactSecrets(raw);
  const visible = message.role === "assistant" ? stripThinking(content).visible : content;
  const tools = message.toolCalls?.length ? `\n[tools: ${message.toolCalls.map(call => call.name).join(", ")}]` : "";
  return { source: visible.trim(), rendered: `${message.role.toUpperCase()}: ${visible}${tools}` };
}

function durableState(messages: readonly ChatMessage[], envelope: string | undefined): string {
  const current = new Map<string, string>();
  const markers = [DURABLE_ENVELOPE_PREFIX, "ACTIVE PLAN", "SESSION STATE / WORKING MEMORY", "ENGAGEMENT SCOPE", "TASK ANALYSIS", RESPONDER_RESULT_LEDGER_PREFIX];
  for (const message of messages) {
    if (message.role !== "system") continue;
    const marker = markers.find(key => message.content.startsWith(key));
    if (!marker || (envelope && marker === DURABLE_ENVELOPE_PREFIX)) continue;
    const text = message.content.length > 4_000 ? message.content.slice(0, 2_500) : message.content;
    current.set(marker, text);
  }
  return [envelope, ...current.values()].filter(Boolean).join("\n\n");
}

function serializedHistory(source: Source) {
  const { messages, start, tailStart, visual, prompt } = source;
  const history = messages.slice(start, visual ? tailStart : messages.length)
    .filter(message => !staleCompactionBlock(message))
    .map(transcriptRecord)
    .filter(record => !record.source || !visual.includes(record.source))
    .map(record => record.rendered).join("\n\n");
  const transcript = [visual && `VISUAL TRANSCRIPT:\n\n${visual}`, history && `OLDER MODEL TURNS:\n\n${history}`]
    .filter(Boolean).join("\n\n---\n\n");
  const prefix = start ? { sourceMessages: messages.slice(0, start) } : {};
  const instruction = { ...prompt, durableState: durableState(messages, prompt.durableState) || undefined };
  return { transcript, prefix, instruction };
}

function serializedBudgets(source: Source, input: ReturnType<typeof serializedHistory>) {
  const { budget } = source;
  const { prefix, instruction } = input;
  const fixed = (content: string) => estimateMessagesTokens([
    ...(prefix.sourceMessages ?? [{ role: "system" as const, content: compactionSystemPrompt(source.options.identity) }]),
    { role: "user", content },
  ]);
  const single = buildCompactionUserPrompt({ ...instruction, source: { kind: "transcript", text: "" }, partialSource: true });
  const map = buildCompactionChunkPrompt({
    chunk: "", index: 0, total: 1, purpose: instruction.purpose, identity: source.options.identity,
    ...(instruction.orchestration ? { orchestration: true } : {}),
  });
  const mapBudget = budget - (COMPACTION_MAP_MAX_COMPLETION_TOKENS - COMPACTION_MAX_COMPLETION_TOKENS);
  const chunkChars = mapBudget > 0 ? Math.max(1, Math.floor((mapBudget - fixed(map) - 8) * 3.3)) : COMPACTION_CHUNK_CHAR_BUDGET;
  const fixedTokens = fixed(single) + 8;
  const bounded = source.options.singlePassInputBudgetTokens !== undefined;
  const sliceChars = bounded ? Math.floor((budget - fixedTokens) * 3.3) : chunkChars;
  return { chunkChars, sliceChars, fixedTokens };
}

function transcriptSlice(source: Source, budget: number) {
  if (source.visual) throw new Error("compaction failed: single-admission compaction cannot slice a visual transcript — run /compact explicitly");
  if (budget <= 0) throw new Error("compaction failed: the context limit leaves no room for a bounded history slice after reserving summary output");
  const { messages, start, tailStart } = source;
  let end = start;
  let chars = 0;
  const records: string[] = [];
  for (let index = start; index < tailStart; index++) {
    const message = messages[index]!;
    if (staleCompactionBlock(message)) continue;
    const { rendered } = transcriptRecord(message);
    if (chars > 0 && chars + rendered.length > budget) break;
    chars += rendered.length + 2;
    records.push(rendered);
    end = index + 1;
  }
  if (end === start) end++;
  while (end < tailStart && messages[end]?.role === "tool") {
    const receipt = messages[end]!;
    records.push(transcriptRecord(receipt).rendered);
    end++;
  }
  return { text: compactExcerpt(records.join("\n\n"), budget), end };
}

async function summarizeTranscript(source: Source, summarize: Summarize): Promise<Summary> {
  const input = serializedHistory(source);
  const { prefix, instruction, transcript } = input;
  const { chunkChars, sliceChars, fixedTokens } = serializedBudgets(source, input);
  const bounded = source.options.singlePassInputBudgetTokens !== undefined;
  if (source.options.singleAdmission && sliceChars <= 0 && !source.visual) {
    throw new CompactionOverLimitError(
      `compaction failed: the context limit leaves no room for the fixed summary input (~${fixedTokens.toLocaleString()} tokens) after reserving tools and summary output; original context retained`,
      fixedTokens,
      source.budget,
    );
  }
  const chunks = chunkTranscriptForCompaction(transcript, chunkChars);
  const retainedStart = source.tailStart;
  const transcriptFits = !bounded || transcript.length <= sliceChars;
  if (chunks.length <= 1 && !source.options.forcePrefixSlice && (transcriptFits || !source.options.singleAdmission)) {
    const prompt = buildCompactionUserPrompt({ ...instruction, source: { kind: "transcript", text: transcript } });
    return { text: await summarize(prompt, { phase: "single", ...prefix }), strategy: "single", retainedStart };
  }
  if (source.options.singleAdmission) {
    const slice = transcriptSlice(source, sliceChars);
    const prompt = buildCompactionUserPrompt({
      ...instruction, source: { kind: "transcript", text: slice.text }, partialSource: slice.end < retainedStart,
    });
    const text = await summarize(prompt, { phase: "single", ...prefix });
    return { text, strategy: "emergency_prefix_slice", retainedStart: slice.end };
  }
  const total = chunks.length;
  const partials = await Promise.all(chunks.map((chunk, index) => {
    const prompt = buildCompactionChunkPrompt({
      chunk, index, total, purpose: instruction.purpose, identity: source.options.identity,
      ...(instruction.orchestration ? { orchestration: true } : {}),
    });
    return summarize(prompt, { phase: "map", index, total, ...prefix });
  }));
  const prompt = buildCompactionReducePrompt({ ...instruction, partials });
  const text = await summarize(prompt, { phase: "reduce", total, ...prefix });
  return { text, strategy: "map_reduce", retainedStart };
}

function memoryMessage(source: Source, text: string, history: ReturnType<typeof continuationHistory>): ChatMessage {
  const { retained, live, skills } = history;
  const cleaned = redactSecrets(redactUserCredentialsFromMemory(text.trim()));
  const normalized = normalizeCompactionSummary(stripThinking(cleaned).visible);
  const reconciled = reconcileCompactionUserInstructions(withoutRecentUserPrompts(stripHiddenSupermanSection(normalized)), source.messages);
  const summary = canonicalMemoryLayout(withoutSkillRecovery(reconciled.summary));
  assertUsableCompactionSummary(summary);
  const prompts = recentUserPrompts(source.messages);
  const mcpContinuity = renderMcpContinuity(usedMcpHistory(source.messages));
  const prefix = compactionMemoryPrefixForPurpose(source.options.purpose);
  return {
    role: "system",
    content: [prefix, summary, mcpContinuity, renderSkillRecovery(skills, source.options.identity), renderRecentUserPrompts(prompts, live, retained)].filter(Boolean).join("\n\n"),
    compaction: {
      recentUserPrompts: prompts.filter(prompt => !prompt.message || !retained.has(prompt.message))
        .map(({ content, truncated }) => ({ content, ...(truncated ? { truncated } : {}) })),
      userInstructions: reconciled.instructions,
      ...compactedMcpTools(source.messages),
      ...(skills.length ? { skills } : {}),
    },
  };
}

function continuationHistory(source: Source, retainedStart: number) {
  const { messages, completed, tailStart } = source;
  const skills = compactedSkills(messages, source.options.identity);
  const live = completed ? undefined : latestUserMessage(messages);
  const protectedMessages = activeSkillMessages(messages, skills.length ? live : undefined);
  if (live) protectedMessages.add(live);
  const tail = retainedContinuation(messages, retainedStart, protectedMessages)
    .filter(message => !isSecurityWorkflowReminderMessage(message));
  const retained = new Set(tail);
  const middle = new Set(messages.slice(retainedStart, tailStart).filter(message => retained.has(message)));
  for (const message of middle) {
    if (message.role === "user" && !message.internal) protectedMessages.add(message);
  }
  return { skills, live, protectedMessages, tail, retained, middle };
}

function continuation(source: Source, summary: Summary, tiers: readonly TailPreferMax[] = TAIL_SOFT_TIERS): ChatMessage[] {
  const { messages, prompt } = source;
  const history = continuationHistory(source, summary.retainedStart);
  const { tail, protectedMessages, middle } = history;
  const head = messages.slice(0, source.start);
  const ledger = [...messages].reverse().find(isResponderResultLedgerMessage);
  if (ledger) head.push(ledger);
  head.push(memoryMessage(source, summary.text, history));
  if (prompt.durableState) head.push({ role: "system", content: prompt.durableState });
  const instructions = latestKeyedBlock(messages, AGENT_INSTRUCTIONS_PREFIX);
  const subagentIndex = latestKeyedBlock(messages, SUBAGENT_INDEX_PREFIX);
  let compacted: ChatMessage[] = [];
  for (const tier of tiers) {
    compacted = [...head, ...trimContinuation(tail, protectedMessages, middle, tier)];
    restoreMcpCatalog(messages, compacted);
    upsertAgentInstructionsMessage(compacted, instructions);
    upsertSubagentIndexMessage(compacted, subagentIndex);
    if (estimateMessagesTokens(compacted) <= POST_COMPACT_SOFT_UPPER_BAND_TOKENS) break;
  }
  collapseOversizedToolHistory(compacted);
  restoreToolResultReferences(messages, compacted);
  if (source.options.identity === "hacker") {
    attachSupermanSkillToMemory(compacted, source.options.supermanSkillBlock);
  }
  if (hasOrphanToolMessages(compacted)) throw new Error("compaction failed: would produce orphan tool messages — keeping full history");
  return compacted;
}

export function resumeCompactedTurn(messages: ChatMessage[], text: string, identity: Identity, limits: TailPreferMax): ChatMessage[] {
  const projected = projectToolHistory(messages).messages;
  const source = summarySource(projected, { identity, preserveActiveTurn: true }, "");
  return continuation(source, { text, strategy: "direct", retainedStart: source.tailStart }, [limits]);
}

export async function compactMessagesWithSummary(
  messages: ChatMessage[], summarize: Summarize, options: CompactOptions = {}, sessionTranscript?: string,
): Promise<CompactResult> {
  const history = projectToolHistory(messages).messages;
  const before = history.length;
  const beforeTokens = estimateMessagesTokens(history);
  const source = summarySource(history, options, redactSecrets(sessionTranscript?.trim() ?? ""));
  if (source.tailStart === source.start && !source.visual) {
    return { messages: history, before, after: before, beforeTokens, afterTokens: beforeTokens, summarized: false };
  }
  const usable: Summarize = async (prompt, stage) => {
    const raw = await summarize(prompt, stage);
    const visible = normalizeCompactionSummary(stripThinking(raw ?? "").visible);
    assertUsableCompactionSummary(visible);
    return visible;
  };
  const summary = await summarizeConversation(source, usable) ?? await summarizeTranscript(source, usable);
  const compacted = continuation(source, summary);
  return {
    messages: compacted, before, after: compacted.length, beforeTokens, afterTokens: estimateMessagesTokens(compacted),
    summarized: true, strategy: summary.strategy,
  };
}

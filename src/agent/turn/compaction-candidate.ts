import type { ChatMessage } from "../../types.js";
import type { SessionPlan } from "../../store/plan.js";
import type { Identity } from "../../identity.js";
import { isRequestContextSystemMessage, REQUEST_CONTEXT_PREFIX } from "../../llm/system-messages.js";
import {
  ACTIVE_SKILLS_PREFIX,
  AGENT_INSTRUCTIONS_PREFIX,
  SUBAGENT_INDEX_PREFIX,
  upsertActiveSkillsMessage,
  upsertAgentInstructionsMessage,
  upsertSubagentIndexMessage,
} from "../injected-blocks.js";
import {
  PLAN_CONTEXT_PREFIX,
  planContextMessage,
  upsertPlanContextMessage,
} from "../plan-tool.js";

export interface CompactionCandidateInput {
  readonly messages: readonly ChatMessage[];
  readonly agentInstructionsBlock: string | undefined;
  readonly subagentIndexBlock?: string | undefined;
  readonly activeSkillsBlock: string | undefined;
  readonly livePlan: SessionPlan | undefined;
  readonly planApproved: boolean;
  readonly identity?: Identity | undefined;
}

export const prepareCompactionCandidateMessages = (
  input: CompactionCandidateInput,
): ChatMessage[] => {
  const replaced = [AGENT_INSTRUCTIONS_PREFIX, ACTIVE_SKILLS_PREFIX];
  const syncIndex = "subagentIndexBlock" in input;
  if (syncIndex) replaced.push(SUBAGENT_INDEX_PREFIX);
  if (input.livePlan) replaced.push(PLAN_CONTEXT_PREFIX);
  const messages = input.messages.filter(message =>
    message.role !== "system" || !replaced.some(prefix => message.content.startsWith(prefix)),
  );
  upsertAgentInstructionsMessage(messages, input.agentInstructionsBlock);
  if (syncIndex) upsertSubagentIndexMessage(messages, input.subagentIndexBlock);
  upsertActiveSkillsMessage(messages, input.activeSkillsBlock);
  if (input.livePlan) {
    upsertPlanContextMessage(
      messages,
      planContextMessage(input.livePlan, input.planApproved, input.identity),
    );
  }
  return messages;
};

export function refreshCompactedSession(messages: ChatMessage[], refresh: () => void): void {
  const scopeIndex = messages.findIndex(isRequestContextSystemMessage);
  const start = messages.length;
  refresh();
  if (scopeIndex < 0) return;
  const replacement = messages.findIndex((message, index) => index >= start && isRequestContextSystemMessage(message));
  if (replacement < 0) return;
  const scope = messages[scopeIndex]!.content.slice(REQUEST_CONTEXT_PREFIX.length).trim();
  const context = messages[replacement]!;
  if (!context.content.includes(scope)) return;
  messages[scopeIndex] = context;
  messages.splice(replacement, 1);
}

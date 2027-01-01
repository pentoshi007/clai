import { createHash } from "node:crypto";
import type { ChatImage, ChatMessage, Mode } from "../../../types.js";
import type { Identity } from "../../../identity.js";
import type { SessionPlan } from "../../../store/plan.js";
import type { AgentPromptSection } from "../../prompt-composer.js";
import { buildPromptSections } from "../prompt-sections.js";
import { composeAgentSystemPrompt } from "../../prompt-composer.js";
import { assembleTurnMessages } from "../message-assembly.js";
import { planContextMessage, removePlanContextMessage, upsertPlanContextMessage } from "../../plan-tool.js";
import type { PlanContextTracker } from "../../plan/context-delta.js";
import {
  MCP_CONTEXT_PREFIX,
  upsertActiveSkillsMessage,
  upsertAgentInstructionsMessage,
  upsertKeyed,
  upsertSubagentIndexMessage,
} from "../../injected-blocks.js";
import { isRequestContextSystemMessage, REQUEST_CONTEXT_PREFIX, upsertRequestContextMessage } from "../../../llm/system-messages.js";
import { attachSupermanSkillToMemory } from "../../../skills/superman-auto.js";
import { SECURITY_TOOLS_PREFIX } from "../../security-tool-availability.js";

export interface TurnMessagesInput {
  readonly prompt: string;
  readonly displayPrompt: string | null | undefined;
  readonly images: ChatImage[] | undefined;
  readonly history: ChatMessage[] | undefined;
  readonly mode: Mode;
  readonly identity?: Identity | undefined;
  readonly systemSections: readonly string[];
  readonly selectedSkillNames: readonly string[];
  readonly nativeToolsActive: boolean;
  readonly inputTokenBudget: number | undefined;
  readonly stableSystemContent: (native: boolean) => string;
  readonly instructionsBlock: string | undefined;
  readonly subagentIndexBlock?: string | undefined;
  readonly skillsBlock: string | undefined;
  readonly supermanSkillBlock?: string | undefined;
  readonly plan: SessionPlan | undefined;
  readonly planApproved: boolean;
  readonly planContextTracker?: PlanContextTracker | undefined;
}

export interface TurnMessages {
  readonly messages: ChatMessage[];
  readonly requestContextMessage: string;
  readonly restoreRequestContext: (messages: ChatMessage[]) => void;
  readonly promptSections: () => AgentPromptSection[];
}

const REVISIONED_SECTIONS = [
  { id: "environment", prefixes: ["REQUEST ENVIRONMENT"] },
  { id: "security-tools", prefixes: [SECURITY_TOOLS_PREFIX] },
  { id: "mode-guidance", prefixes: ["AGENT MODE", "PLAN MODE"] },
  { id: "plan-protocol", prefixes: ["PLAN PROTOCOL"] },
  { id: "task-protocol", prefixes: ["TASK UPDATES"] },
  { id: "findings-index", prefixes: ["SESSION FINDINGS INDEX"] },
  { id: "job-titles", prefixes: ["SHELL JOB TITLES"] },
  { id: "workspace", prefixes: ["WORKSPACE STATUS"] },
  { id: "rea-workflow", prefixes: ["REA WORKFLOW"] },
  { id: "project-notes", prefixes: ["Project context from .clai/context.md:"], clear: "Project context from .clai/context.md:\nNo current project notes; earlier copies are not active context." },
  { id: "location", prefixes: ["ACTIVE PROJECT ROOT:", "USER DESTINATION:"], clear: "PROJECT LOCATION UPDATE: No active project root or user destination; do not use earlier declarations." },
] as const;

const REA_MANAGE_HEADER = "Tool rea.manage result (exit=0, ok=true):\n";

function extractReaManageWorkflow(message: ChatMessage): string | undefined {
  if (message.role !== "tool" || message.toolResultEvidence?.reference) return undefined;
  if (message.name !== undefined && message.name !== "rea.manage") return undefined;
  if (message.ok === false || !message.content.startsWith(REA_MANAGE_HEADER)) return undefined;
  const body = message.content.slice(REA_MANAGE_HEADER.length);
  if (body.startsWith("REA WORKFLOW\n")) return body;
  const marker = body.indexOf("\nREA WORKFLOW\n");
  return marker >= 0 ? body.slice(marker + 1) : undefined;
}

function retainedContextRevisions(history: readonly ChatMessage[]): Map<string, string | null> {
  const latest = new Map<string, string | null>();
  for (let index = history.length - 1; index >= 0 && latest.size < REVISIONED_SECTIONS.length; index--) {
    const message = history[index]!;
    if (message.role === "tool") {
      const workflow = latest.has("rea-workflow") ? undefined : extractReaManageWorkflow(message);
      if (workflow) latest.set("rea-workflow", createHash("sha256").update(workflow).digest("hex"));
      continue;
    }
    if (!isRequestContextSystemMessage(message) || !message.contextRevisions) continue;
    for (const [id, revision] of Object.entries(message.contextRevisions)) {
      if (!latest.has(id)) latest.set(id, revision);
    }
  }
  return latest;
}

function requestContextDelta(sections: AgentPromptSection[], history: readonly ChatMessage[]) {
  const latest = retainedContextRevisions(history);
  const revisions: Record<string, string | null> = {};
  for (const definition of REVISIONED_SECTIONS) {
    const { id, prefixes } = definition;
    const index = sections.findIndex(section => prefixes.some(prefix => section.content.startsWith(prefix)));
    if (index >= 0) {
      const revision = createHash("sha256").update(sections[index]!.content).digest("hex");
      if (latest.get(id) === revision) sections.splice(index, 1);
      else revisions[id] = revision;
    } else if ("clear" in definition && typeof latest.get(id) === "string") {
      sections.push({ kind: "context", mandatory: true, content: definition.clear });
      revisions[id] = null;
    }
  }
  return revisions;
}

function renderRequestContext(input: TurnMessagesInput, sections: AgentPromptSection[], history: readonly ChatMessage[]) {
  const revisions = requestContextDelta(sections, history);
  const { content } = composeAgentSystemPrompt({
    mode: input.mode,
    nativeToolsActive: input.nativeToolsActive,
    maxTokens: input.inputTokenBudget ? Math.min(2_000, Math.floor(input.inputTokenBudget * 0.4)) : undefined,
    sections,
  });
  return { body: content, revisions };
}

export const composeTurnMessages = (input: TurnMessagesInput): TurnMessages => {
  const mcpContext = input.systemSections.find((section) => section.startsWith(MCP_CONTEXT_PREFIX));
  const promptSections = (): AgentPromptSection[] =>
    buildPromptSections({
      systemSections: input.systemSections.filter((section) => section !== mcpContext),
      selectedSkillNames: input.selectedSkillNames,
      prompt: input.prompt,
      mode: input.mode,
      identity: input.identity,
    });
  const requestContext = renderRequestContext(input, promptSections(), input.history ?? []);
  const { messages, requestContextMessage } = assembleTurnMessages({
    prompt: input.prompt,
    displayPrompt: input.displayPrompt,
    images: input.images,
    history: input.history,
    systemPrompt: input.stableSystemContent(input.nativeToolsActive),
    requestContext: requestContext.body,
  });
  const restoreRequestContext = (target: ChatMessage[]): void => {
    const context = renderRequestContext(input, promptSections(), target);
    upsertRequestContextMessage(target, `${REQUEST_CONTEXT_PREFIX}\n${context.body}`, context.revisions);
  };
  upsertRequestContextMessage(messages, requestContextMessage, requestContext.revisions);
  upsertKeyed(messages, MCP_CONTEXT_PREFIX, mcpContext);
  upsertAgentInstructionsMessage(messages, input.instructionsBlock);
  upsertSubagentIndexMessage(messages, input.subagentIndexBlock);
  upsertActiveSkillsMessage(messages, input.skillsBlock);
  if (input.identity === "hacker") {
    attachSupermanSkillToMemory(messages, input.supermanSkillBlock);
  }
  if (!input.plan || input.identity === "hacker") removePlanContextMessage(messages);
  else if (input.planContextTracker) input.planContextTracker.emit(messages, input.plan, input.planApproved);
  else upsertPlanContextMessage(messages, planContextMessage(input.plan, input.planApproved, input.identity));
  return { messages, requestContextMessage, restoreRequestContext, promptSections };
};

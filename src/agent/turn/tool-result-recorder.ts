import type { ChatMessage, ToolCall, ToolResult } from "../../types.js";
import { dedupeToolContextOutput } from "../reliability-policy.js";
import {
  maybeAppendPlanModeReminder,
  PLAN_REMINDER_TOAST,
} from "../plan-mode-reminders.js";
import { appendToolResult } from "../tool-history.js";
import type { Identity } from "../../identity.js";

export interface ToolResultRecorderPorts {
  readonly messages: ChatMessage[];
  readonly useNativeToolHistory: boolean;
  readonly deferredPostToolMessages: ChatMessage[];
  readonly seenHashes: Map<string, boolean>;
  readonly sourceScope?: string | undefined;
  readonly remindedAt: Set<number>;
  readonly writeNotice: (level: "info" | "warn", text: string) => void;
  readonly identity?: Identity | undefined;
}

export interface ToolResultRecord {
  readonly id: string;
  readonly call: ToolCall;
  readonly result: ToolResult;
  readonly contextOutput: string;
  readonly isPlanMode: boolean;
  readonly planApproved: boolean;
  readonly hasDraftPlan: boolean;
  readonly productiveStep: number;
  readonly kindHint: "pentest" | "coding" | "general";
}

const deferredImageMessage = (
  call: ToolCall,
  result: ToolResult,
): ChatMessage | undefined => {
  if (!result.images?.length) return undefined;
  const count = result.images.length;
  return {
    role: "user",
    internal: true,
    content:
      `[${call.name}] The ${count === 1 ? "image" : `${count} images`} you asked to look at ` +
      `${count === 1 ? "is" : "are"} attached to this message` +
      `${count === 1 ? "" : ", in the order you requested them"}: ` +
      `${result.images.map((image) => image.path ?? "(unnamed)").join(", ")}. ` +
      "Judge them from the pixels and continue the task.",
    images: result.images,
  };
};

export const nativeHistoryToolName = (
  messages: readonly ChatMessage[],
  toolCallId: string,
  fallback: string,
): string => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const call = messages[index]?.toolCalls?.find(
      (candidate) => candidate.id === toolCallId,
    );
    if (call) return call.name;
  }
  return fallback;
};

function hasCompleteResult(result: ToolResult, content: string): boolean {
  const elided = result.truncated || result.suppressedRepeat || result.outputPath || result.images?.length || result.subagentReceipt;
  return result.ok && !result.exitCode && !result.sensitive && !elided && content.length >= 400 && result.output.trim() === content.trim();
}

function recordedResult(ports: ToolResultRecorderPorts, record: ToolResultRecord) {
  const { call, result, contextOutput } = record;
  if (call.name === "mcp.search" && result.ok) return { content: result.output, evidence: undefined, reminded: false };
  const header = `Tool ${call.name} result (exit=${result.exitCode ?? 0}, ok=${result.ok}):\n`;
  const reminder = maybeAppendPlanModeReminder(header + contextOutput, {
    isPlanMode: record.isPlanMode, planApproved: record.planApproved, hasDraftPlan: record.hasDraftPlan,
    productiveStep: record.productiveStep, alreadyRemindedAt: ports.remindedAt,
    step: record.productiveStep, kindHint: record.kindHint, identity: ports.identity,
  });
  if (reminder.reminded || !hasCompleteResult(result, contextOutput)) return { ...reminder, evidence: undefined };
  const deduped = dedupeToolContextOutput({
    content: contextOutput, toolName: call.name, args: call.args, header, sourceScope: ports.sourceScope,
    seenHashes: ports.seenHashes, messages: ports.messages,
  });
  return { content: header + deduped.content, evidence: deduped.evidence, reminded: false };
}

export const createToolResultRecorder = (ports: ToolResultRecorderPorts) => ({
  record: (record: ToolResultRecord): void => {
    const { call, result, id } = record;
    const { content, evidence, reminded } = recordedResult(ports, record);
    if (reminded) {
      ports.remindedAt.add(record.productiveStep);
      ports.writeNotice("info", PLAN_REMINDER_TOAST);
    }
    if (ports.useNativeToolHistory) {
      appendToolResult(ports.messages, id, content, nativeHistoryToolName(ports.messages, id, call.name), result.ok);
    } else {
      ports.messages.push({ role: "tool", content });
    }
    const message = ports.messages[ports.messages.length - 1]!;
    if (result.mcpTools?.length) message.mcpTools = result.mcpTools;
    if (evidence) message.toolResultEvidence = evidence;
    if (result.subagentReceipt && content.includes(result.output)) message.subagentReceipt = result.subagentReceipt;
    const deferred = deferredImageMessage(call, result);
    if (deferred) ports.deferredPostToolMessages.push(deferred);
  },
});

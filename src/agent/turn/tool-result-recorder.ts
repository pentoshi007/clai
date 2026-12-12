import type { ChatMessage, ToolCall, ToolResult } from "../../types.js";
import { dedupeToolContextOutput } from "../reliability-policy.js";
import {
  maybeAppendPlanModeReminder,
  PLAN_REMINDER_TOAST,
} from "../plan-mode-reminders.js";
import { appendToolResult } from "../tool-history.js";

export interface ToolResultRecorderPorts {
  readonly messages: ChatMessage[];
  readonly useNativeToolHistory: boolean;
  readonly deferredPostToolMessages: ChatMessage[];
  readonly seenHashes: Map<string, { toolName: string; count: number }>;
  readonly remindedAt: Set<number>;
  readonly writeNotice: (level: "info" | "warn", text: string) => void;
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

const nativeHistoryToolName = (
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

export const createToolResultRecorder = (ports: ToolResultRecorderPorts) => ({
  record: (record: ToolResultRecord): void => {
    const { call, result, contextOutput } = record;
    const header = `Tool ${call.name} result (exit=${result.exitCode ?? 0}, ok=${result.ok}):\n`;
    const completeRead = call.name === "fs.read" && result.ok &&
      !result.sensitive && !result.truncated && !result.suppressedRepeat &&
      result.output.trim() === contextOutput;
    const deduped = dedupeToolContextOutput({
      content: contextOutput,
      toolName: call.name,
      read: completeRead ? { args: call.args, header } : undefined,
      artifactPath: result.outputPath,
      seenHashes: ports.seenHashes,
      messages: ports.messages,
    });
    const reminded = maybeAppendPlanModeReminder(header + deduped.content, {
      isPlanMode: record.isPlanMode,
      planApproved: record.planApproved,
      hasDraftPlan: record.hasDraftPlan,
      productiveStep: record.productiveStep,
      alreadyRemindedAt: ports.remindedAt,
      step: record.productiveStep,
      kindHint: record.kindHint,
    });
    const toolContent = reminded.content;
    if (reminded.reminded) {
      ports.remindedAt.add(record.productiveStep);
      ports.writeNotice("info", PLAN_REMINDER_TOAST);
    }
    if (ports.useNativeToolHistory) {
      appendToolResult(
        ports.messages,
        record.id,
        toolContent,
        nativeHistoryToolName(ports.messages, record.id, call.name),
        result.ok,
      );
    } else {
      ports.messages.push({ role: "tool", content: toolContent });
    }
    if (result.subagentReceipt && deduped.content.includes(result.output)) {
      const message = ports.messages.at(-1);
      if (message) message.subagentReceipt = result.subagentReceipt;
    }
    const deferred = deferredImageMessage(call, result);
    if (deferred) ports.deferredPostToolMessages.push(deferred);
  },
});

import { randomUUID } from "node:crypto";
import { sanitizeSubagentText, SUBAGENT_LIMITS } from "../../store/subagents.js";
import type { SubagentFollowup, SubagentMessage, SubagentMessageDraft, SubagentMessageSource } from "./types.js";

export const MAILBOX_LIMITS = Object.freeze({ unread: 8, sentPerAttempt: 12, toMain: 2_000 });

function messageText(value: unknown, name: string, maximum: number): string {
  if (typeof value !== "string" || value.length > maximum) throw new Error(`${name} must contain 1 to ${maximum} characters.`);
  const clean = sanitizeSubagentText(value).trim();
  if (!clean) throw new Error(`${name} must contain 1 to ${maximum} characters.`);
  return clean;
}

function createMessage(from: SubagentMessageSource, text: string, context?: string, priority?: SubagentMessage["priority"]): SubagentMessage {
  return Object.freeze({
    id: randomUUID(), from, text,
    ...(context ? { context } : {}),
    ...(priority ? { priority } : {}),
    timestamp: Date.now(),
  });
}

export function messageToSubagent(draft: SubagentMessageDraft): SubagentMessage {
  return createMessage(
    draft.from ?? "main",
    messageText(draft.text, "message", SUBAGENT_LIMITS.prompt),
    draft.context === undefined ? undefined : messageText(draft.context, "context", SUBAGENT_LIMITS.context),
    draft.priority,
  );
}

export function messageToMain(text: string, priority?: SubagentMessage["priority"]): SubagentMessage {
  return createMessage("subagent", messageText(text, "message", MAILBOX_LIMITS.toMain), undefined, priority);
}

export function enqueueMessage(unread: readonly SubagentMessage[] | undefined, message: SubagentMessage): readonly SubagentMessage[] {
  if ((unread?.length ?? 0) >= MAILBOX_LIMITS.unread) {
    throw new Error(`${MAILBOX_LIMITS.unread} messages are already waiting to be read. Wait for them to be picked up.`);
  }
  return Object.freeze([...(unread ?? []), message]);
}

export interface DrainedMessages {
  readonly followup: SubagentFollowup;
  readonly unread: readonly SubagentMessage[];
}

export function drainMessages(messages: readonly SubagentMessage[]): DrainedMessages | undefined {
  const prompts: string[] = [];
  const contexts: string[] = [];
  const length = (parts: readonly string[], next: string): number => parts.reduce((total, part) => total + part.length + 2, next.length);
  const sender = messages[0]?.from;
  let taken = 0;
  for (const { from, text, context } of messages) {
    if (from !== sender) break;
    if (length(prompts, text) > SUBAGENT_LIMITS.prompt || (context && length(contexts, context) > SUBAGENT_LIMITS.context)) break;
    prompts.push(text);
    if (context) contexts.push(context);
    taken += 1;
  }
  if (!taken) return undefined;
  return {
    followup: Object.freeze({
      prompt: prompts.join("\n\n"),
      ...(contexts.length ? { context: contexts.join("\n\n") } : {}),
      ...(sender === "user" ? { from: "user" as const } : {}),
    }),
    unread: Object.freeze(messages.slice(taken)),
  };
}

export function senderLabel(from: SubagentMessageSource | undefined): string {
  return from === "user" ? "the user" : "the main agent";
}

export function promptBlockText(prompt: string, context?: string | undefined): string {
  return context?.trim() ? `${prompt.trim()}\n\nContext:\n${context.trim()}` : prompt.trim();
}

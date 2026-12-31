import type { Identity } from "../../identity.js";
import type { ChatMessage } from "../../types.js";
import { PLAN_TOOL_NAMES } from "../../tools/definitions.js";
import { FINDING_TOOL_NAMES } from "../../tools/definitions/findings.js";
import { fromWireName } from "../../llm/tool-protocol.js";
import { isRequestContextSystemMessage } from "../../llm/system-messages.js";

function incompatibleContext(message: ChatMessage, identity: Identity): boolean {
  if (message.role !== "system") return false;
  if (identity === "hacker" && message.content.startsWith("ACTIVE PLAN")) return true;
  if (!isRequestContextSystemMessage(message)) return false;
  if (identity === "hacker") return /^(?:PLAN PROTOCOL|Plan status:|TASK UPDATES|PLAN MODE|ASK MODE)/m.test(message.content);
  return /^SESSION FINDINGS INDEX/m.test(message.content);
}

function hiddenToolResult(message: ChatMessage, restricted: (name: string) => boolean, omitted: ReadonlySet<string>): boolean {
  if (message.role !== "tool") return false;
  const name = message.name ?? /^Tool (\S+) result/.exec(message.content)?.[1];
  if (name && restricted(name)) return true;
  return !!message.toolCallId && omitted.has(message.toolCallId);
}

export function identityHistory(history: ChatMessage[] | undefined, identity: Identity): ChatMessage[] | undefined {
  if (!history?.length) return history;
  const hidden = identity === "hacker" ? PLAN_TOOL_NAMES : FINDING_TOOL_NAMES;
  const restricted = (name: string) => hidden.has(fromWireName(name) ?? name);
  const omitted = new Set<string>();
  const visible: ChatMessage[] = [];
  for (const message of history) {
    if (incompatibleContext(message, identity) || hiddenToolResult(message, restricted, omitted)) continue;
    const toolCalls = message.toolCalls?.filter(call => {
      if (!restricted(call.name)) return true;
      omitted.add(call.id);
      return false;
    });
    if (!toolCalls || toolCalls.length === message.toolCalls?.length) visible.push(message);
    else if (toolCalls.length || message.content) visible.push({ role: "assistant", content: message.content, toolCalls });
  }
  return visible;
}

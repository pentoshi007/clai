import type {
  ChatMessage,
  NativeToolCall,
  ToolCall,
} from "../../../types.js";
import type { BoundCall } from "../contracts.js";
import { bindSchedule } from "./call-scheduling.js";
import { parseToolCallSlots } from "../../parser/parse-entry.js";
import {
  ensureUniqueToolCallIds,
  toolCallIdsInHistory,
} from "../../tool-history.js";
import {
  canonicalizeTurnCall,
  type ToolNameCanonicalizer,
} from "./canonicalize-turn-call.js";

export const syntheticToolCallId = (index: number): string =>
  `call_text_${index}`;

const boundFromNative = (
  native: NativeToolCall,
  index: number,
  mcpRuntime?: ToolNameCanonicalizer | undefined,
): BoundCall => {
  const call = native.args?._parseError
    ? {
        name: native.name || "unknown",
        args: {
          __nativeParseError: true,
          _raw: native.args._raw,
        },
      }
    : canonicalizeTurnCall({ name: native.name, args: native.args }, mcpRuntime);
  return bindSchedule({ index, callNumber: index + 1, id: native.id, call, native, wireId: native.id });
};

export const bindToolCalls = (input: {
  readonly nativeToolCalls: readonly NativeToolCall[];
  readonly visible: string;
  readonly thinkContent: string;
  readonly primaryCall: ToolCall | undefined;
  readonly mcpRuntime?: ToolNameCanonicalizer | undefined;
}): BoundCall[] => {
  if (input.nativeToolCalls.length) {
    return input.nativeToolCalls.map((native, index) =>
      boundFromNative(native, index, input.mcpRuntime),
    );
  }
  const slots = parseToolCallSlots(input.visible || input.thinkContent);
  if (!slots.some(Boolean) && input.primaryCall) slots.push(input.primaryCall);
  const bound: BoundCall[] = [];
  for (const [offset, rawCall] of slots.entries()) {
    if (!rawCall) continue;
    const call = canonicalizeTurnCall(rawCall, input.mcpRuntime);
    const index = bound.length;
    const id = syntheticToolCallId(index);
    const native = { id, name: call.name, args: call.args };
    bound.push(bindSchedule({ index, callNumber: offset + 1, id, call, native }, slots));
  }
  return bound;
};

export interface ReconciledCallIds {
  readonly historyNativeCalls: NativeToolCall[];
  readonly bound: BoundCall[];
  readonly toRun: BoundCall[];
}

export const reconcileToolCallIds = (
  bound: readonly BoundCall[],
  toRun: readonly BoundCall[],
  messages: readonly ChatMessage[],
): ReconciledCallIds => {
  const historyNativeCalls = ensureUniqueToolCallIds(
    bound.map((entry) => entry.native),
    toolCallIdsInHistory(messages),
  );
  const rebound = bound.map((entry, index) => {
    const fixed = historyNativeCalls[index]!;
    return { ...entry, id: fixed.id, native: fixed };
  });
  const reboundToRun = toRun
    .map((old) => rebound.find((entry) => entry.call === old.call) ?? old)
    .map((entry, index) => ({ ...entry, index }));
  return { historyNativeCalls, bound: rebound, toRun: reboundToRun };
};

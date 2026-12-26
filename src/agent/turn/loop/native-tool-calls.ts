import type { NativeToolCall, ToolCall } from "../../../types.js";
import { formatToolArgs } from "../../tool-call-parser.js";
import type { TurnLoopDeps } from "./deps.js";
import type { StreamDeferredToolCall, StreamSession } from "./stream-session.js";
import {
  canonicalizeTurnCall,
  type ToolNameCanonicalizer,
} from "./canonicalize-turn-call.js";

export interface NativeCardPorts {
  readonly deferredToolCalls: StreamDeferredToolCall[];
  readonly callIds: string[];
  readonly allocateEventId: () => string;
  readonly markPrinted: (eventId: string) => void;
  readonly mcpRuntime?: ToolNameCanonicalizer | undefined;
}

const PLACEHOLDER_NAME = "…";

const appendCards = (
  ports: NativeCardPorts,
  calls: readonly NativeToolCall[],
): void => {
  for (let index = 0; index < calls.length; index += 1) {
    const native = calls[index]!;
    const call = canonicalizeTurnCall(
      { name: native.name, args: native.args },
      ports.mcpRuntime,
    );
    const eventId = ports.callIds[index] ?? ports.allocateEventId();
    ports.callIds[index] = eventId;
    ports.markPrinted(eventId);
    ports.deferredToolCalls.push({ eventId, call, shown: false });
  }
};

const reconcileCards = (
  ports: NativeCardPorts,
  calls: readonly NativeToolCall[],
): void => {
  for (let index = 0; index < calls.length; index += 1) {
    const native = calls[index]!;
    const call = canonicalizeTurnCall(
      { name: native.name, args: native.args },
      ports.mcpRuntime,
    );
    const existing = ports.deferredToolCalls[index];
    if (existing && existing.call.name !== PLACEHOLDER_NAME) {
      ports.callIds[index] = existing.eventId;
      existing.call = call;
      continue;
    }
    const eventId = existing?.eventId ?? ports.callIds[index] ?? ports.allocateEventId();
    ports.callIds[index] = eventId;
    ports.markPrinted(eventId);
    const entry: StreamDeferredToolCall = {
      eventId,
      call,
      shown: existing?.shown ?? false,
    };
    if (existing) ports.deferredToolCalls[index] = entry;
    else ports.deferredToolCalls.push(entry);
  }
};

export const syncNativeToolCallCards = (
  ports: NativeCardPorts,
  calls: readonly NativeToolCall[],
): void => {
  if (calls.length === 0) return;
  if (ports.deferredToolCalls.length === 0) appendCards(ports, calls);
  else reconcileCards(ports, calls);
};

export const firstNativeToolCall = (
  calls: readonly NativeToolCall[],
  mcpRuntime?: ToolNameCanonicalizer | undefined,
): ToolCall | undefined => {
  const first = calls[0];
  if (!first) return undefined;
  if (first.args?._parseError) {
    return {
      name: first.name || "unknown",
      args: { __nativeParseError: true, _raw: first.args._raw },
    };
  }
  return canonicalizeTurnCall({ name: first.name, args: first.args }, mcpRuntime);
};

export function publishToolCards(
  ports: Pick<TurnLoopDeps, "nextToolEventId" | "alreadyPrintedIds" | "writeToolCall">,
  stream: Pick<StreamSession, "deferredToolCalls" | "callIds">,
  calls: readonly ToolCall[],
): void {
  for (const [index, call] of calls.entries()) {
    const deferred = stream.deferredToolCalls[index];
    const id = deferred?.eventId ?? stream.callIds[index] ?? ports.nextToolEventId();
    stream.callIds[index] = id;
    ports.alreadyPrintedIds.add(id);
    if (deferred?.shown && deferred.call.name === call.name && formatToolArgs(deferred.call) === formatToolArgs(call)) continue;
    ports.writeToolCall(id, call);
  }
}

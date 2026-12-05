import type { CompletionResult, NativeToolCall } from "../types.js";
import { fromWireName, parseToolArguments } from "./tool-protocol.js";
import { parseResponsesUsage } from "./responses-usage.js";
export { parseResponsesUsage } from "./responses-usage.js";
import type { TokenUsage } from "./token-usage.js";
import {
  createReasoningArtifact,
  createReasoningArtifactProvenance,
} from "./reasoning-artifacts.js";
import type { ResponsesDialectConfig } from "./responses-config.js";
import { captureResponsesReplay, preservesResponsesOutput } from "./responses-replay.js";

export interface ToolCallAccumulator {
  id?: string;
  name?: string;
  arguments: string;
  callId?: string;
}

export interface ResponsesReasoningItemPosition {
  readonly sequence: number;
  readonly toolCallIndex?: number | undefined;
}

export interface ParsedResponsesOutput {
  text: string;
  toolCalls: NativeToolCall[];
  usage?: TokenUsage | undefined;
  reasoningSummary: string;
  reasoningItems: Array<Record<string, unknown>>;
  reasoningItemPositions: ResponsesReasoningItemPosition[];
  outputItems?: readonly Record<string, unknown>[] | undefined;
}

function reasoningTextParts(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  let out = "";
  for (const part of value) {
    if (typeof part === "string") {
      out += part;
    } else if (part && typeof part === "object") {
      const record = part as Record<string, unknown>;
      if (typeof record.text === "string") out += record.text;
    }
  }
  return out;
}

function extractReasoningSummary(item: unknown, reasoningContent = false): string {
  if (!item || typeof item !== "object") return "";
  const obj = item as Record<string, unknown>;
  for (const field of [obj.summary, obj.reasoning, obj.text, reasoningContent ? obj.content : undefined]) {
    const text = reasoningTextParts(field);
    if (text) return text;
  }
  return "";
}

function parseStreamToolArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return parseToolArguments(raw);
  }
}

function parseResponsesFunctionCall(
  obj: Record<string, unknown>,
  index: number,
): NativeToolCall {
  const callId =
    typeof obj.call_id === "string"
      ? obj.call_id
      : typeof obj.id === "string"
        ? obj.id
        : `call_${index}`;
  const nameWire = typeof obj.name === "string" ? obj.name : "";
  const canonical = fromWireName(nameWire) ?? nameWire;
  const rawArgs =
    typeof obj.arguments === "string"
      ? obj.arguments
      : JSON.stringify(obj.arguments ?? {});
  return {
    id: callId,
    name: canonical,
    args: parseStreamToolArgs(rawArgs),
    rawArguments: rawArgs,
  };
}

function appendAssistantMessageText(
  obj: Record<string, unknown>,
  current: string,
): string {
  const content = obj.content;
  if (!Array.isArray(content)) return current;
  let text = current;
  for (const block of content) {
    if (block && typeof block === "object") {
      const b = block as Record<string, unknown>;
      if (b.type === "output_text" && typeof b.text === "string") {
        text += b.text as string;
      }
    }
  }
  return text;
}

export function parseResponsesOutput(data: {
  output?: unknown;
  usage?: unknown;
  id?: string;
}, reasoningContent = false): ParsedResponsesOutput {
  const output = Array.isArray(data.output) ? data.output : [];
  let text = "";
  let reasoningSummary = "";
  const toolCalls: NativeToolCall[] = [];
  const reasoningItems: Array<Record<string, unknown>> = [];
  const reasoningItemSequences: number[] = [];
  const toolCallSequences: Array<{ sequence: number; toolCallIndex: number }> =
    [];
  for (const [sequence, item] of output.entries()) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    if (obj.type === "message" && obj.role === "assistant") {
      text = appendAssistantMessageText(obj, text);
    } else if (obj.type === "reasoning") {
      const s = extractReasoningSummary(obj, reasoningContent);
      if (s) reasoningSummary += s;
      if (typeof obj.encrypted_content === "string" && obj.encrypted_content) {
        reasoningItems.push({ ...obj });
        reasoningItemSequences.push(sequence);
      }
    } else if (obj.type === "function_call") {
      toolCallSequences.push({ sequence, toolCallIndex: toolCalls.length });
      toolCalls.push(parseResponsesFunctionCall(obj, toolCalls.length));
    }
  }
  const reasoningItemPositions = reasoningItemSequences.map((sequence) => {
    const followingTool = toolCallSequences.find(
      (toolCall) => toolCall.sequence > sequence,
    );
    return followingTool
      ? { sequence, toolCallIndex: followingTool.toolCallIndex }
      : { sequence };
  });
  return {
    text,
    toolCalls,
    usage: parseResponsesUsage(data.usage),
    reasoningSummary,
    reasoningItems,
    reasoningItemPositions,
    outputItems: output,
  };
}

export function responsesReasoningArtifacts(
  config: ResponsesDialectConfig,
  model: string,
  items: readonly Record<string, unknown>[],
  positions: readonly ResponsesReasoningItemPosition[],
) {
  const provenance = createReasoningArtifactProvenance({
    provider: config.providerId,
    model,
    dialect: config.artifactDialect,
    endpoint: config.baseUrl,
  });
  const artifacts = items.map((item, index) => {
    const position = positions[index] ?? { sequence: index };
    const replayable = position.toolCallIndex !== undefined;
    return createReasoningArtifact({
      kind: "encrypted",
      raw: item,
      provenance,
      replay: preservesResponsesOutput(config.providerId)
        ? { scope: "all-history", persistence: "all-turns" }
        : replayable
        ? { scope: "tool-turn", persistence: "tool-turn" }
        : { scope: "none", persistence: "never" },
      position: {
        sequence: position.sequence,
        placement: replayable ? "before-tool-call" : "assistant",
        ...(replayable ? { toolCallIndex: position.toolCallIndex } : {}),
      },
    });
  });
  return artifacts.length ? artifacts : undefined;
}

export function collectDoneToolCalls(
  toolCallState: Map<string, ToolCallAccumulator>,
): NativeToolCall[] {
  const toolCalls: NativeToolCall[] = [];
  for (const [, state] of toolCallState) {
    if (!state.name) continue;
    const canonical = state.name
      ? (fromWireName(state.name) ?? state.name)
      : (state.name ?? "");
    const raw = state.arguments;
    toolCalls.push({
      id: state.callId ?? state.id ?? `call_${toolCalls.length}`,
      name: canonical,
      args: parseStreamToolArgs(raw),
      rawArguments: raw,
    });
  }
  return toolCalls;
}

export function collectEofToolCalls(
  toolCallState: Map<string, ToolCallAccumulator>,
): NativeToolCall[] {
  const toolCalls: NativeToolCall[] = [];
  for (const [, state] of toolCallState) {
    if (!state.name && !state.arguments) continue;
    const name = state.name || "";
    const canonical = name ? (fromWireName(name) ?? name) : "";
    if (!canonical) continue;
    const raw = state.arguments;
    toolCalls.push({
      id: state.callId ?? state.id ?? `call_${toolCalls.length}`,
      name: canonical,
      args: parseStreamToolArgs(raw || "{}"),
      rawArguments: raw,
    });
  }
  return toolCalls;
}

function completionFinishReason(
  toolCalls: readonly NativeToolCall[],
  outputBudgetIncomplete: boolean,
): "tool_calls" | "length" | "stop" {
  if (toolCalls.length) return "tool_calls";
  return outputBudgetIncomplete ? "length" : "stop";
}

function reasoningResultFields(
  parsed: ParsedResponsesOutput,
): Record<string, unknown> {
  if (parsed.reasoningItems.length) {
    return {
      reasoningBlock: {
        text: parsed.reasoningSummary,
        items: parsed.reasoningItems,
      },
    };
  }
  if (parsed.reasoningSummary) {
    return { reasoningBlock: { text: parsed.reasoningSummary } };
  }
  return {};
}

export function isOutputBudgetIncomplete(
  data: Record<string, unknown>,
  outputBudgetFromUsage?: boolean,
): boolean {
  const details = data.incomplete_details as Record<string, unknown> | undefined;
  if (data.status === "incomplete" && details?.reason === "max_output_tokens") return true;
  if (!outputBudgetFromUsage || typeof data.max_output_tokens !== "number" || data.max_output_tokens <= 0) return false;
  const usage = parseResponsesUsage(data.usage);
  return usage !== undefined && usage.completionTokens >= data.max_output_tokens;
}

export interface CompletionAssembly {
  config: ResponsesDialectConfig;
  model: string;
  responseId?: string | undefined;
  parsed: ParsedResponsesOutput;
  usage: TokenUsage | undefined;
  reasoningArtifacts: ReturnType<typeof responsesReasoningArtifacts>;
  outputBudgetIncomplete: boolean;
}

export function assembleCompletionResult(
  input: CompletionAssembly,
): CompletionResult {
  const {
    config,
    model,
    responseId,
    parsed,
    usage,
    reasoningArtifacts,
    outputBudgetIncomplete,
  } = input;
  const api = config.providerId === "meta" ? "meta-responses" : "responses";
  const responsesReplay = captureResponsesReplay(config, model, parsed.outputItems);
  const toolCalls = config.outputBudgetFromUsage && outputBudgetIncomplete ? [] : parsed.toolCalls;
  return {
    text: parsed.text,
    provider: config.providerId,
    model,
    api,
    ...(config.finishOnTerminalEvent && typeof responseId === "string" ? { responseId } : {}),
    ...(toolCalls.length ? { toolCalls } : {}),
    finishReason: completionFinishReason(toolCalls, outputBudgetIncomplete),
    ...(usage ? { usage } : {}),
    ...reasoningResultFields(parsed),
    ...(reasoningArtifacts ? { reasoningArtifacts } : {}),
    ...(responsesReplay ? { responsesReplay } : {}),
  };
}

export function assembleCompletionResultWithThinking(
  input: CompletionAssembly & { thinkingEnabled?: boolean | undefined },
): CompletionResult {
  const base = assembleCompletionResult(input);
  if (input.thinkingEnabled === false) {
    const { reasoningBlock: _rb, reasoningArtifacts: _ra, ...rest } = base as unknown as Record<string, unknown>;
    return rest as unknown as CompletionResult;
  }
  return base;
}

export { extractReasoningSummary };

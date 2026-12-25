import { observeToolArguments } from "../generation-context.js";
import type { NativeToolCall } from "../../types.js";
import {
  fromWireName,
  MAX_TOOL_ARG_BYTES,
  parseToolArguments,
  syntheticToolCallId,
} from "../tool-protocol.js";
import type {
  AnthropicStreamBlock,
  AnthropicThinkingBlock,
  AnthropicToolStreamState,
} from "./anthropic-tools.js";

type StreamEvent = {
  type?: string;
  index?: number;
  content_block?: {
    type?: string;
    id?: string;
    name?: string;
    text?: string;
    thinking?: string;
    signature?: string;
  };
  delta?: {
    type?: string;
    text?: string;
    thinking?: string;
    partial_json?: string;
    signature?: string;
  };
};

type StreamUpdate = {
  textDelta?: string;
  thinkingDelta?: string;
  toolCallDelta?: {
    index: number;
    id?: string;
    name?: string;
    argumentsBytes?: number;
    nameBecameKnown?: boolean;
  };
};

function startBlock(
  state: AnthropicToolStreamState,
  index: number,
  content: NonNullable<StreamEvent["content_block"]>,
): StreamUpdate {
  const kind = content.type;
  if (kind === "text") {
    const text = content.text ?? "";
    state.blocks.set(index, { kind, json: "", text, signature: "" });
    state.text += text;
    return {};
  }
  if (kind === "thinking") {
    const text = content.thinking ?? "";
    const signature = content.signature ?? "";
    state.blocks.set(index, { kind, json: "", text, signature });
    state.thinking += text;
    state.thinkingSignature += signature;
    return {};
  }
  if (kind !== "tool_use") return {};
  const identity = content.id === undefined ? {} : { id: content.id };
  const block: AnthropicStreamBlock = { kind, ...identity, json: "", text: "", signature: "" };
  state.blocks.set(index, block);
  if (!content.name) return {};
  block.name = content.name;
  const name = fromWireName(content.name) ?? content.name;
  return { toolCallDelta: { index, ...identity, name, argumentsBytes: 0, nameBecameKnown: true } };
}

function appendToolInput(block: AnthropicStreamBlock, index: number, fragment: string): StreamUpdate {
  block.json += fragment;
  if (block.json.length > MAX_TOOL_ARG_BYTES) {
    throw new Error(
      `Tool call arguments exceeded ${MAX_TOOL_ARG_BYTES} bytes — split the file or reduce content size.`,
    );
  }
  if (block.kind !== "tool_use") return {};
  observeToolArguments(index, block.json);
  if (block.json.length % 4096 >= fragment.length) return {};
  return {
    toolCallDelta: {
      index,
      ...(block.id !== undefined ? { id: block.id } : {}),
      ...(block.name ? { name: fromWireName(block.name) ?? block.name } : {}),
      argumentsBytes: block.json.length,
    },
  };
}

export function handleAnthropicStreamEvent(state: AnthropicToolStreamState, event: StreamEvent): StreamUpdate {
  const index = event.index ?? 0;
  if (event.type === "content_block_start" && event.content_block) return startBlock(state, index, event.content_block);
  if (event.type !== "content_block_delta" || !event.delta) return {};
  const block = state.blocks.get(index) ?? { kind: "text", json: "", text: "", signature: "" };
  state.blocks.set(index, block);
  return appendBlockDelta(state, index, block, event.delta);
}

function appendBlockDelta(
  state: AnthropicToolStreamState,
  index: number,
  block: AnthropicStreamBlock,
  delta: NonNullable<StreamEvent["delta"]>,
): StreamUpdate {
  if (delta.type === "text_delta" && delta.text) {
    block.text += delta.text;
    state.text += delta.text;
    return { textDelta: delta.text };
  }
  if (delta.type === "thinking_delta" && delta.thinking) {
    block.text += delta.thinking;
    state.thinking += delta.thinking;
    return { thinkingDelta: delta.thinking };
  }
  if (delta.type === "signature_delta" && delta.signature) {
    block.signature += delta.signature;
    state.thinkingSignature += delta.signature;
  }
  if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
    return appendToolInput(block, index, delta.partial_json);
  }
  return {};
}

export function finalizeAnthropicToolStream(state: AnthropicToolStreamState): {
  text: string;
  thinkingText: string;
  thinkingBlocks: AnthropicThinkingBlock[];
  toolCalls: NativeToolCall[];
  thinkingSignature?: string;
} {
  const toolCalls: NativeToolCall[] = [];
  const thinkingBlocks: Array<Omit<AnthropicThinkingBlock, "toolCallIndex">> =
    [];
  const toolCallSequences: Array<{ sequence: number; toolCallIndex: number }> =
    [];
  const indices = [...state.blocks.keys()].sort((a, b) => a - b);
  for (const index of indices) {
    const block = state.blocks.get(index)!;
    if (block.kind === "thinking") {
      thinkingBlocks.push({
        sequence: index,
        thinking: block.text,
        ...(block.signature ? { signature: block.signature } : {}),
        raw: {
          type: "thinking",
          thinking: block.text,
          ...(block.signature ? { signature: block.signature } : {}),
        },
      });
      continue;
    }
    if (block.kind !== "tool_use") continue;
    const wire = block.name ?? "";
    const args = parseToolArguments(block.json);
    const toolCallIndex = toolCalls.length;
    toolCalls.push({
      id: block.id ?? syntheticToolCallId(index),
      name: fromWireName(wire) ?? wire,
      args,
      ...(block.json ? { rawArguments: block.json } : {}),
    });
    toolCallSequences.push({ sequence: index, toolCallIndex });
  }
  const positionedThinkingBlocks = thinkingBlocks.map((block) => {
    const followingTool = toolCallSequences.find(
      (toolCall) => toolCall.sequence > block.sequence,
    );
    return followingTool
      ? { ...block, toolCallIndex: followingTool.toolCallIndex }
      : block;
  });
  return {
    text: state.text.trim(),
    thinkingText: state.thinking.trim(),
    thinkingBlocks: positionedThinkingBlocks,
    toolCalls,
    ...(state.thinkingSignature
      ? { thinkingSignature: state.thinkingSignature }
      : {}),
  };
}

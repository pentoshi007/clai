import { createHash, randomUUID } from "node:crypto";
import type {
  ChatMessage,
  CompletionRequest,
  NativeToolCall,
  ToolDefinition,
} from "../types.js";
import {
  createReasoningArtifactReplayTarget,
  reasoningArtifactSignature,
  reasoningArtifactText,
  reasoningArtifactsForMessage,
  selectReasoningArtifactsForReplay,
} from "./reasoning-artifacts.js";
import { KIRO_CLI_ORIGIN } from "./kiro-identity.js";

const KIRO_AGENT_TASK_TYPE = "vibe";
const KIRO_SYSTEM_ACKNOWLEDGEMENT = "I will follow these instructions.";

function uuidFromHex(hex: string): string {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function kiroUuid(seed: string): string {
  return uuidFromHex(createHash("md5").update(seed).digest("hex"));
}

export function kiroConversationId(seedContent: string, affinity?: string): string {
  const seed = affinity ? `kiro-${affinity}` : seedContent.trim();
  return `sess_${seed ? kiroUuid(seed.slice(0, 4000)) : randomUUID()}`;
}

export function kiroAgentContinuationId(
  conversationId: string,
  messages: readonly ChatMessage[],
): string {
  const prompts = messages.filter((message) => message.role === "user");
  return kiroUuid(
    `continuation-${conversationId}-${prompts.length}-${prompts.at(-1)?.content ?? ""}`,
  );
}

export function sanitizeKiroToolName(name: string): string {
  return name.slice(0, 64).replace(/[^a-zA-Z0-9_-]/g, "_") || "tool";
}

export interface KiroToolSpecification {
  toolSpecification: {
    name: string;
    description: string;
    inputSchema: { json: Record<string, unknown> };
  };
}

export function formatKiroTools(tools?: ToolDefinition[]): KiroToolSpecification[] {
  if (!tools || tools.length === 0) return [];
  return tools.map((tool) => ({
    toolSpecification: {
      name: sanitizeKiroToolName(tool.wireName || tool.name),
      description: (tool.description || `Tool: ${tool.name}`).slice(0, 10237),
      inputSchema: {
        json: tool.parameters as unknown as Record<string, unknown>,
      },
    },
  }));
}

function imageFormatFromMediaType(mediaType: string): string {
  const lower = mediaType.toLowerCase();
  if (lower.includes("jpeg") || lower.includes("jpg")) return "jpeg";
  if (lower.includes("png")) return "png";
  if (lower.includes("gif")) return "gif";
  if (lower.includes("webp")) return "webp";
  return "png";
}

export interface KiroToolResult {
  toolUseId: string;
  content: Array<{ text: string }>;
  status: "success" | "error";
}

export interface KiroToolUse {
  toolUseId: string;
  name: string;
  input: Record<string, unknown>;
}

export interface KiroImage {
  format: string;
  source: { bytes: string };
}

export interface KiroTurn {
  role: "user" | "assistant";
  content: string;
  reasoningContent?:
    | { reasoningText: { text: string; signature: string } }
    | { redactedContent: string }
    | undefined;
  toolCalls?: NativeToolCall[] | undefined;
  toolResults?: KiroToolResult[] | undefined;
  toolUses?: KiroToolUse[] | undefined;
  images?: KiroImage[] | undefined;
}

export interface KiroNormalizedConversation {
  systemPrompt: string;
  turns: KiroTurn[];
}

const KIRO_AGENTIC_INSTRUCTION =
  "When modifying or creating files, keep writes concise:\n- Maximum 350 lines per file write/tool call (recommended 300 lines or fewer).\n- Prefer targeted, incremental edits instead of rewriting entire files.\n- For large files, write or append in chunks across multiple tool calls.";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function replayReasoningContent(
  message: ChatMessage,
  request: CompletionRequest,
  upstreamModel: string,
): KiroTurn["reasoningContent"] {
  const replayTarget = createReasoningArtifactReplayTarget({
    provider: "kiro",
    model: upstreamModel,
    dialect: "kiro-eventstream",
  });
  const replayed = request.forceReasoningReplay === false
    ? []
    : selectReasoningArtifactsForReplay({
        artifacts: reasoningArtifactsForMessage(message),
        target: replayTarget,
        context: {
          hasToolCalls: Boolean(message.toolCalls?.length),
          forceScope: request.forceReasoningReplay === true,
        },
        observe: request.onReasoningArtifactReplayDecision,
      });
  const signed = replayed.find((artifact) =>
    reasoningArtifactText(artifact) && reasoningArtifactSignature(artifact)
  );
  if (signed) {
    return {
      reasoningText: {
        text: reasoningArtifactText(signed)!,
        signature: reasoningArtifactSignature(signed)!,
      },
    };
  }
  const redacted = replayed.find((artifact) => {
    const raw = asRecord(artifact.raw);
    return artifact.kind === "encrypted" && typeof raw?.redactedContent === "string";
  });
  const redactedRaw = redacted ? asRecord(redacted.raw) : undefined;
  return typeof redactedRaw?.redactedContent === "string"
    ? { redactedContent: redactedRaw.redactedContent }
    : undefined;
}

function appendUserTurn(turns: KiroTurn[], message: ChatMessage): void {
  const images = (message.images ?? []).map((image) => ({
    format: imageFormatFromMediaType(image.mediaType),
    source: { bytes: image.dataBase64 },
  }));
  const last = turns[turns.length - 1];
  if (last?.role === "user") {
    if (message.content) {
      last.content = last.content ? `${last.content}\n\n${message.content}` : message.content;
    }
    if (images.length > 0) last.images = [...(last.images ?? []), ...images];
    return;
  }
  turns.push({
    role: "user",
    content: message.content || "",
    images: images.length > 0 ? images : undefined,
  });
}

function dedupeToolUses(toolUses: KiroToolUse[]): KiroToolUse[] {
  const seen = new Set<string>();
  return toolUses.filter((use) => {
    if (!use.toolUseId) return true;
    if (seen.has(use.toolUseId)) return false;
    seen.add(use.toolUseId);
    return true;
  });
}

function dedupeToolResults(toolResults: KiroToolResult[]): KiroToolResult[] {
  const seen = new Set<string>();
  return toolResults.filter((result) => {
    if (!result.toolUseId) return true;
    if (seen.has(result.toolUseId)) return false;
    seen.add(result.toolUseId);
    return true;
  });
}

function appendAssistantTurn(
  turns: KiroTurn[],
  message: ChatMessage,
  request: CompletionRequest,
  upstreamModel: string,
): void {
  const reasoningContent = replayReasoningContent(message, request, upstreamModel);
  const toolUses = dedupeToolUses(
    (message.toolCalls ?? [])
      .filter((call) => call.id)
      .map((call) => ({
        toolUseId: call.id,
        name: sanitizeKiroToolName(call.name),
        input: call.args ?? {},
      })),
  );
  const last = turns[turns.length - 1];
  if (last?.role === "assistant") {
    if (message.content) {
      last.content = last.content ? `${last.content}\n\n${message.content}` : message.content;
    }
    if (reasoningContent && !last.reasoningContent) last.reasoningContent = reasoningContent;
    if (toolUses.length > 0) {
      last.toolUses = dedupeToolUses([...(last.toolUses ?? []), ...toolUses]);
    }
    return;
  }
  turns.push({
    role: "assistant",
    content: message.content || "",
    reasoningContent,
    toolUses: toolUses.length > 0 ? toolUses : undefined,
  });
}

function appendToolTurn(turns: KiroTurn[], message: ChatMessage): void {
  const toolResult: KiroToolResult = {
    toolUseId: message.toolCallId || "tool_result",
    content: [{ text: message.content || "" }],
    status: message.ok === false ? "error" : "success",
  };
  const last = turns[turns.length - 1];
  if (last?.role === "user") {
    last.toolResults = dedupeToolResults([...(last.toolResults ?? []), toolResult]);
    return;
  }
  turns.push({ role: "user", content: "", toolResults: [toolResult] });
}

/**
 * Normalizes clai's chat history into the turn list kiro-cli sends. The leading
 * system message becomes the request-level system prompt; later system messages
 * are demoted into user turns so the model still sees them in order.
 */
function syntheticMissingToolResult(toolUseId: string): KiroToolResult {
  return {
    toolUseId,
    content: [{ text: "(No tool result was recorded for the preceding tool call.)" }],
    status: "error",
  };
}

function sanitizeKiroTurns(rawTurns: KiroTurn[]): KiroTurn[] {
  const turns = rawTurns[0]?.role === "assistant"
    ? [{ role: "user" as const, content: "Hello" }, ...rawTurns]
    : rawTurns;
  const sanitized: KiroTurn[] = [];
  for (let index = 0; index < turns.length; index += 1) {
    const turn = turns[index]!;
    if (turn.role === "user") {
      if (turn.toolResults?.length) {
        const cleaned = { ...turn };
        delete cleaned.toolResults;
        sanitized.push(cleaned);
      } else {
        sanitized.push(turn);
      }
      continue;
    }
    sanitized.push(turn);
    if (!turn.toolUses?.length) continue;
    const expectedIds = turn.toolUses.map((use) => use.toolUseId).filter(Boolean);
    const expectedSet = new Set(expectedIds);
    const next = turns[index + 1];
    if (next?.role === "user") {
      const matched = (next.toolResults ?? []).filter((result) =>
        expectedSet.has(result.toolUseId),
      );
      const answered = new Set(matched.map((result) => result.toolUseId));
      const missing = expectedIds
        .filter((id) => !answered.has(id))
        .map(syntheticMissingToolResult);
      if (
        matched.length === (next.toolResults?.length ?? 0) &&
        missing.length === 0
      ) {
        sanitized.push(next);
      } else {
        const toolResults = [...matched, ...missing];
        sanitized.push({
          ...next,
          ...(toolResults.length > 0 ? { toolResults } : {}),
        });
      }
      index += 1;
      continue;
    }
    if (expectedIds.length > 0) {
      sanitized.push({
        role: "user",
        content: "",
        toolResults: expectedIds.map(syntheticMissingToolResult),
      });
    }
  }
  return sanitized;
}

function demotedSystemMessage(message: ChatMessage): ChatMessage {
  const content = message.content.startsWith("[SYSTEM]")
    ? message.content
    : `[SYSTEM]\n${message.content}`;
  return { ...message, role: "user", content };
}

function appendKiroMessage(
  turns: KiroTurn[],
  message: ChatMessage,
  request: CompletionRequest,
  upstreamModel: string,
): void {
  if (message.role === "user") appendUserTurn(turns, message);
  else if (message.role === "assistant") {
    appendAssistantTurn(turns, message, request, upstreamModel);
  } else if (message.role === "tool") appendToolTurn(turns, message);
  else if (message.content.trim()) appendUserTurn(turns, demotedSystemMessage(message));
}

export function normalizeKiroTurns(
  request: CompletionRequest,
  upstreamModel: string,
  options: { agentic?: boolean | undefined } = {},
): KiroNormalizedConversation {
  const leadingSystem = request.messages.findIndex((message) => message.role === "system");
  const systemParts = [
    options.agentic ? KIRO_AGENTIC_INSTRUCTION : "",
    request.messages[leadingSystem]?.content.trim() ?? "",
  ].filter(Boolean);
  const turns: KiroTurn[] = [];

  for (const [index, message] of request.messages.entries()) {
    if (index !== leadingSystem) appendKiroMessage(turns, message, request, upstreamModel);
  }

  const repaired = sanitizeKiroTurns(turns);
  if (repaired[repaired.length - 1]?.role !== "user") {
    repaired.push({ role: "user", content: "continue" });
  }
  for (const turn of repaired) {
    if (turn.role !== "user" || turn.content.trim() || turn.toolResults?.length) continue;
    turn.content = "continue";
  }

  return { systemPrompt: systemParts.join("\n\n").trim(), turns: repaired };
}

export interface KiroUserInputMessage {
  content: string;
  userInputMessageContext?: { toolResults?: KiroToolResult[]; tools?: KiroToolSpecification[] };
  origin: string;
  modelId: string;
  images?: KiroImage[];
}

export interface KiroAssistantResponseMessage {
  content: string;
  toolUses?: KiroToolUse[];
  reasoningContent?: KiroTurn["reasoningContent"];
}

export type KiroHistoryEntry =
  | { userInputMessage: KiroUserInputMessage }
  | { assistantResponseMessage: KiroAssistantResponseMessage };

export interface KiroConversationState {
  conversationId: string;
  rootConversationId: string;
  agentContinuationId: string;
  agentTaskType: string;
  chatTriggerType: "MANUAL";
  history: KiroHistoryEntry[];
  currentMessage: { userInputMessage: KiroUserInputMessage };
}

function kiroUserMessage(
  turn: KiroTurn,
  modelId: string,
  origin: string,
  context?: KiroUserInputMessage["userInputMessageContext"],
): { userInputMessage: KiroUserInputMessage } {
  return {
    userInputMessage: {
      content: turn.content,
      ...(context ? { userInputMessageContext: context } : {}),
      origin,
      modelId,
      ...(turn.images?.length ? { images: turn.images } : {}),
    },
  };
}

function kiroHistoryEntry(turn: KiroTurn, modelId: string, origin: string): KiroHistoryEntry {
  if (turn.role === "assistant") {
    return {
      assistantResponseMessage: {
        content: turn.content,
        ...(turn.toolUses?.length ? { toolUses: turn.toolUses } : {}),
        ...(turn.reasoningContent ? { reasoningContent: turn.reasoningContent } : {}),
      },
    };
  }
  const context = turn.toolResults?.length ? { toolResults: turn.toolResults } : undefined;
  return kiroUserMessage(turn, modelId, origin, context);
}

function kiroSystemHistory(
  systemPrompt: string,
  modelId: string,
  origin: string,
): KiroHistoryEntry[] {
  if (!systemPrompt) return [];
  return [
    kiroUserMessage({ role: "user", content: systemPrompt }, modelId, origin),
    { assistantResponseMessage: { content: KIRO_SYSTEM_ACKNOWLEDGEMENT } },
  ];
}

function prefixUserTurns(turns: KiroTurn[], prefix: string | undefined): KiroTurn[] {
  if (!prefix) return turns;
  return turns.map((turn) => {
    if (turn.role !== "user") return turn;
    return { ...turn, content: turn.content ? `${prefix}\n\n${turn.content}` : prefix };
  });
}

export function buildKiroConversationState(input: {
  conversation: KiroNormalizedConversation;
  modelId: string;
  origin?: string | undefined;
  conversationId: string;
  agentContinuationId: string;
  agentTaskType?: string | undefined;
  tools?: KiroToolSpecification[] | undefined;
  userTurnPrefix?: string | undefined;
  systemField?: boolean | undefined;
}): KiroConversationState {
  const { conversation, modelId, conversationId } = input;
  const origin = input.origin ?? KIRO_CLI_ORIGIN;
  const turns = prefixUserTurns(conversation.turns, input.userTurnPrefix);
  const current = turns[turns.length - 1]!;
  const currentContext = {
    ...(current.toolResults?.length ? { toolResults: current.toolResults } : {}),
    ...(input.tools?.length ? { tools: input.tools } : {}),
  };

  return {
    currentMessage: kiroUserMessage(current, modelId, origin, currentContext),
    chatTriggerType: "MANUAL",
    conversationId,
    history: [
      ...kiroSystemHistory(input.systemField ? "" : conversation.systemPrompt, modelId, origin),
      ...turns.slice(0, -1).map((turn) => kiroHistoryEntry(turn, modelId, origin)),
    ],
    agentContinuationId: input.agentContinuationId,
    agentTaskType: input.agentTaskType ?? KIRO_AGENT_TASK_TYPE,
    rootConversationId: conversationId,
  };
}

export type KiroResponsesInputItem =
  | { role: "user"; content: string | Array<Record<string, unknown>> }
  | { role: "assistant"; content: string }
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | { type: "function_call_output"; call_id: string; output: string }
  | { type: "reasoning"; summary: []; encrypted_content: string };

function reasoningEnvelope(content: NonNullable<KiroTurn["reasoningContent"]>): string {
  if ("redactedContent" in content && content.redactedContent) {
    return JSON.stringify({ redactedContent: content.redactedContent });
  }
  if ("reasoningText" in content && content.reasoningText) {
    return JSON.stringify({
      reasoningText: {
        text: content.reasoningText.text,
        ...(content.reasoningText.signature
          ? { signature: content.reasoningText.signature }
          : {}),
      },
    });
  }
  return "";
}

function responsesImage(image: KiroImage): Record<string, unknown> {
  return {
    type: "input_image",
    image_url: `data:image/${image.format.toLowerCase()};base64,${image.source.bytes}`,
  };
}

function userResponsesItems(message: KiroUserInputMessage): KiroResponsesInputItem[] {
  const outputs: KiroResponsesInputItem[] = (message.userInputMessageContext?.toolResults ?? [])
    .map((result) => ({
      type: "function_call_output",
      call_id: result.toolUseId,
      output: result.content.map((part) => part.text).join("\n"),
    }));
  const images = (message.images ?? []).filter((image) => image.source.bytes);
  if (images.length > 0) {
    const text = message.content ? [{ type: "input_text", text: message.content }] : [];
    return [...outputs, { role: "user", content: [...text, ...images.map(responsesImage)] }];
  }
  return message.content ? [...outputs, { role: "user", content: message.content }] : outputs;
}

function assistantResponsesItems(
  message: KiroAssistantResponseMessage,
): KiroResponsesInputItem[] {
  const items: KiroResponsesInputItem[] = [];
  const encrypted = message.reasoningContent ? reasoningEnvelope(message.reasoningContent) : "";
  if (encrypted) items.push({ type: "reasoning", summary: [], encrypted_content: encrypted });
  if (message.content) items.push({ role: "assistant", content: message.content });
  for (const call of message.toolUses ?? []) {
    items.push({
      type: "function_call",
      call_id: call.toolUseId,
      name: call.name,
      arguments: JSON.stringify(call.input),
    });
  }
  return items;
}

function responsesItems(entry: KiroHistoryEntry): KiroResponsesInputItem[] {
  return "userInputMessage" in entry
    ? userResponsesItems(entry.userInputMessage)
    : assistantResponsesItems(entry.assistantResponseMessage);
}

export interface KiroCreateResponseBody {
  model: string;
  input: KiroResponsesInputItem[];
  instructions?: string;
  tools?: Array<Record<string, unknown>>;
  stream: true;
  origin: string;
  profileArn?: string;
  metadata: Record<string, string>;
  reasoning?: Record<string, string>;
}

function responsesTools(
  tools: KiroToolSpecification[] | undefined,
): Array<Record<string, unknown>> | undefined {
  if (!tools?.length) return undefined;
  return tools.map((tool) => ({
    type: "function",
    name: tool.toolSpecification.name,
    description: tool.toolSpecification.description,
    parameters: tool.toolSpecification.inputSchema.json,
  }));
}

function reasoningField(
  fields: Record<string, unknown> | undefined,
): Record<string, string> | undefined {
  const thinking = asRecord(fields?.thinking);
  const type = typeof thinking?.type === "string" && thinking.type ? thinking.type : undefined;
  const display =
    typeof thinking?.display === "string" && thinking.display ? thinking.display : undefined;
  let effort: string | undefined;
  for (const key of ["output_config", "reasoning"]) {
    const holder = asRecord(fields?.[key]);
    if (typeof holder?.effort === "string" && holder.effort) {
      effort = holder.effort;
      break;
    }
  }
  if (!type && !effort && !display) return undefined;
  return {
    ...(type ? { type } : {}),
    ...(effort ? { effort } : {}),
    ...(display ? { summary: display } : {}),
  };
}

export function buildKiroCreateResponseBody(input: {
  conversationState: KiroConversationState;
  modelId: string;
  instructions?: string | undefined;
  origin?: string | undefined;
  profileArn?: string | undefined;
  agentMode?: string | undefined;
  modeIdentifier?: string | undefined;
  additionalModelRequestFields?: Record<string, unknown> | undefined;
}): KiroCreateResponseBody {
  const state = input.conversationState;
  const metadata: Record<string, string> = {};
  if (input.agentMode) metadata["kiro:agent_mode"] = input.agentMode;
  if (input.modeIdentifier) metadata["kiro:mode_identifier"] = input.modeIdentifier;
  if (state.agentTaskType === "spec") metadata["kiro:agent_task_type"] = "spec";
  metadata["kiro:conversation_id"] = state.conversationId;
  metadata["kiro:root_conversation_id"] = state.rootConversationId;
  metadata["kiro:agent_continuation_id"] = state.agentContinuationId;

  const tools = responsesTools(state.currentMessage.userInputMessage.userInputMessageContext?.tools);
  const reasoning = reasoningField(input.additionalModelRequestFields);
  return {
    model: input.modelId,
    input: [...state.history, state.currentMessage].flatMap(responsesItems),
    ...(input.instructions ? { instructions: input.instructions } : {}),
    ...(tools ? { tools } : {}),
    stream: true,
    origin: input.origin ?? KIRO_CLI_ORIGIN,
    ...(input.profileArn ? { profileArn: input.profileArn } : {}),
    metadata,
    ...(reasoning ? { reasoning } : {}),
  };
}

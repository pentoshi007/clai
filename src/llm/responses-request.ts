import { applyResponsesSearch, supportsMcpSearch } from "./mcp-search.js";
import { createHash } from "node:crypto";

import type {
  ChatMessage,
  CompletionRequestPurpose,
  NativeToolCall,
  ReasoningArtifactReplayObserver,
  ReasoningArtifactReplayTarget,
  ReasoningPreference,
  ToolChoice,
  ToolDefinition,
} from "../types.js";
import { isTextOnlyModel, toWireName } from "./tool-protocol.js";
import { wireToolArguments } from "./tool-wire/argument-repair.js";
import {
  reasoningArtifactItems,
  reasoningArtifactsForMessage,
  selectReasoningArtifactsForReplay,
} from "./reasoning-artifacts.js";
import { compileRequestPlan } from "./request-plan.js";
import { modelCatalogFacts } from "./capabilities.js";
import { isGrokProvider } from "./grok-family.js";
import { hasMainEffortKnowledge, mainEffortProbe, mainEffortVerdict } from "./main-effort-discovery.js";
import type { RequestPlanV1 } from "./request-plan.js";
import type { ResponsesDialectConfig } from "./responses-config.js";
import { stripImagesFromMessages } from "./wire/capability-errors.js";
import { responsesReplayItems } from "./responses-replay.js";
import { markSystemTurn } from "./system-messages.js";
import {
  invalidNativeToolHistoryIndexes,
  portableToolCallContent,
  portableToolResultContent,
} from "./adapters/tool-history.js";

interface ResponsesReplayOptions {
  readonly target: ReasoningArtifactReplayTarget;
  readonly observe?: ReasoningArtifactReplayObserver | undefined;
}

interface ReplayArtifactEntry {
  items: Array<Record<string, unknown>>;
  toolCallIndex?: number | undefined;
}

export interface BuildResponsesBodyOptions {
  model: string;
  messages: ChatMessage[];
  maxTokens?: number | undefined;
  temperature?: number | undefined;
  stream: boolean;
  reasoning?: ReasoningPreference | undefined;
  toolChoice?: ToolChoice | undefined;
  tools?: ToolDefinition[] | undefined;
  parallelToolCalls?: boolean | undefined;
  purpose?: CompletionRequestPurpose | undefined;
  reasoningArtifactReplayObserver?: ReasoningArtifactReplayObserver | undefined;
}

function responsesReplayArtifacts(
  message: ChatMessage,
  replay: ResponsesReplayOptions,
): ReplayArtifactEntry[] {
  return selectReasoningArtifactsForReplay({
    artifacts: reasoningArtifactsForMessage(message),
    target: replay.target,
    context: { hasToolCalls: Boolean(message.toolCalls?.length) },
    observe: replay.observe,
  })
    .filter((artifact) => artifact.kind === "encrypted")
    .sort((left, right) => left.position.sequence - right.position.sequence)
    .map((artifact) => {
      const byId = artifact.position.toolCallId
        ? message.toolCalls?.findIndex(
            (toolCall) => toolCall.id === artifact.position.toolCallId,
          )
        : undefined;
      const toolCallIndex =
        artifact.position.toolCallIndex ??
        (byId !== undefined && byId >= 0 ? byId : undefined);
      return {
        items: reasoningArtifactItems(artifact),
        ...(toolCallIndex === undefined ? {} : { toolCallIndex }),
      };
    });
}

function appendReplayItems(
  input: Array<Record<string, unknown>>,
  entries: readonly { items: Array<Record<string, unknown>> }[],
): void {
  for (const entry of entries) input.push(...entry.items);
}

function systemInputItem(
  message: ChatMessage,
  role: "system" | "developer" = "system",
): Record<string, unknown> {
  return {
    type: "message",
    role,
    content: [{ type: "input_text", text: message.content }],
  };
}

function toolInputItem(message: ChatMessage): Record<string, unknown> {
  return {
    type: "function_call_output",
    call_id: message.toolCallId ?? fallbackToolCallId(message),
    output: message.content,
  };
}

export const fallbackToolCallId = (message: ChatMessage): string => {
  const digest = createHash("sha256")
    .update(message.name ?? "", "utf8")
    .update("\0", "utf8")
    .update(message.content ?? "", "utf8")
    .digest("hex")
    .slice(0, 16);
  return `call_${digest}`;
};

export const assistantMessageId = (message: ChatMessage): string => {
  const digest = createHash("sha256")
    .update(message.role, "utf8")
    .update("\0", "utf8")
    .update(message.content ?? "", "utf8");
  for (const toolCall of message.toolCalls ?? []) {
    digest.update("\0", "utf8").update(toolCall.id, "utf8");
  }
  return `msg_${digest.digest("hex").slice(0, 16)}`;
};

function appendUserImageBlock(
  blocks: Array<Record<string, unknown>>,
  img: NonNullable<ChatMessage["images"]>[number],
): void {
  const mt = (img.mediaType || "").toLowerCase();
  const dataUrl = `data:${img.mediaType};base64,${img.dataBase64}`;
  if (mt === "application/pdf") {
    const filename = img.path
      ? img.path.split("/").pop() || "document.pdf"
      : "document.pdf";
    blocks.push({ type: "input_file", filename, file_data: dataUrl });
    return;
  }
  if (mt.startsWith("video/")) {
    blocks.push({ type: "input_video", video_url: dataUrl });
    return;
  }
  if (mt.startsWith("audio/")) {
    blocks.push({
      type: "input_audio",
      input_audio: {
        data: img.dataBase64,
        format: mt.includes("wav") ? "wav" : "mp3",
      },
    } as unknown as Record<string, unknown>);
    return;
  }
  blocks.push({ type: "input_image", image_url: dataUrl, detail: "high" });
}

function appendUserInput(
  input: Array<Record<string, unknown>>,
  message: ChatMessage,
  supportsVision: boolean,
): void {
  const blocks: Array<Record<string, unknown>> = [];
  if (message.content)
    blocks.push({ type: "input_text", text: message.content });
  if (supportsVision && message.images && message.images.length > 0) {
    for (const img of message.images) appendUserImageBlock(blocks, img);
  }
  if (blocks.length === 0) blocks.push({ type: "input_text", text: "" });
  input.push({ type: "message", role: "user", content: blocks });
}

function groupArtifactsByTool(
  replayArtifacts: readonly ReplayArtifactEntry[],
): Map<number, ReplayArtifactEntry[]> {
  const artifactsByTool = new Map<number, ReplayArtifactEntry[]>();
  for (const artifact of replayArtifacts) {
    if (artifact.toolCallIndex === undefined) continue;
    const current = artifactsByTool.get(artifact.toolCallIndex) ?? [];
    current.push(artifact);
    artifactsByTool.set(artifact.toolCallIndex, current);
  }
  return artifactsByTool;
}

function appendAssistantToolTurn(
  input: Array<Record<string, unknown>>,
  message: ChatMessage,
  replayArtifacts: readonly ReplayArtifactEntry[],
  functionCallItemIds: boolean,
): void {
  const leadingArtifacts = replayArtifacts.filter(
    (artifact) => artifact.toolCallIndex === undefined,
  );
  const artifactsByTool = groupArtifactsByTool(replayArtifacts);
  appendReplayItems(input, leadingArtifacts);
  if (message.content && message.content.trim()) {
    input.push({
      type: "message",
      id: assistantMessageId(message),
      role: "assistant",
      content: message.content,
    });
  }
  for (const [toolCallIndex, tc] of message.toolCalls!.entries()) {
    appendReplayItems(input, artifactsByTool.get(toolCallIndex) ?? []);
    input.push({
      type: "function_call",
      ...(functionCallItemIds ? { id: functionCallItemId(tc.id) } : {}),
      call_id: tc.id,
      name: toWireName(tc.name),
      arguments: wireToolArguments(tc.rawArguments, tc.args),
    });
  }
}

function functionCallItemId(callId: string): string {
  return `fc_${createHash("sha256").update(callId).digest("hex").slice(0, 32)}`;
}

function appendAssistantInput(
  input: Array<Record<string, unknown>>,
  message: ChatMessage,
  replay: ResponsesReplayOptions,
  functionCallItemIds: boolean,
): void {
  const replayArtifacts = responsesReplayArtifacts(message, replay);
  if (message.toolCalls && message.toolCalls.length > 0) {
    appendAssistantToolTurn(input, message, replayArtifacts, functionCallItemIds);
    return;
  }
  appendReplayItems(input, replayArtifacts);
  if (message.content !== undefined && message.content !== null) {
    input.push({
      type: "message",
      id: assistantMessageId(message),
      role: "assistant",
      content: message.content,
    });
  }
}

function toResponsesInput(
  messages: ChatMessage[],
  supportsVision: boolean,
  replay: ResponsesReplayOptions,
  config?: ResponsesDialectConfig | undefined,
  supportsTools = true,
): Array<Record<string, unknown>> {
  const input: Array<Record<string, unknown>> = [];
  const visibleMessages = supportsVision
    ? messages
    : stripImagesFromMessages(messages);
  const invalidHistory = invalidNativeToolHistoryIndexes(visibleMessages);
  const systemRole = config?.systemRole ?? "system";
  for (const [index, message] of visibleMessages.entries()) {
    const portable = invalidHistory.has(index) ||
      (!supportsTools && (message.role === "tool" || Boolean(message.toolCalls?.length)));
    if (message.role === "system") {
      if (config?.instructionsField === "instructions") {
        appendUserInput(input, { ...message, role: "user", content: markSystemTurn(message.content) }, supportsVision);
      } else {
        input.push(systemInputItem(message, systemRole));
      }
    } else if (message.role === "user") {
      appendUserInput(input, message, supportsVision);
    } else if (message.role === "assistant") {
      const originalItems = portable
        ? undefined
        : responsesReplayItems(message, replay.target);
      if (originalItems) {
        input.push(...originalItems);
        continue;
      }
      if (portable) {
        input.push({
          type: "message",
          id: assistantMessageId(message),
          role: "assistant",
          content: portableToolCallContent(message, toWireName),
        });
      } else {
        appendAssistantInput(input, message, replay, config?.functionCallItemIds === true);
      }
    } else if (message.role === "tool") {
      if (portable) {
        appendUserInput(
          input,
          {
            ...message,
            role: "user",
            content: portableToolResultContent(message, toWireName),
          },
          supportsVision,
        );
      } else {
        input.push(toolInputItem(message));
      }
    }
  }
  return input;
}

function toResponsesTools(
  tools: ToolDefinition[] | undefined,
  strict?: boolean | undefined,
): Array<Record<string, unknown>> | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((t) => ({
    type: "function",
    name: t.wireName,
    description: t.description,
    parameters: t.parameters,
    ...(strict === undefined ? {} : { strict }),
  }));
}

function responsesMaxOutputTokens(plan: RequestPlanV1): number {
  const reasoningOn = Boolean(plan.controls.reasoning?.enabled);
  const defaultMax = reasoningOn ? 8192 : 4096;
  const requestedMax = Math.max(
    16,
    plan.controls.requestedMaxTokens ?? defaultMax,
  );
  return plan.policy.limits.outputTokens === undefined
    ? requestedMax
    : Math.min(requestedMax, plan.policy.limits.outputTokens);
}

function applyResponsesTools(
  body: Record<string, unknown>,
  tools: Array<Record<string, unknown>> | undefined,
  parallelToolCalls: boolean | undefined,
  omitParallelToolCalls?: boolean | undefined,
): void {
  if (!tools) return;
  body.tools = tools;
  body.tool_choice = "auto";
  if (!omitParallelToolCalls) {
    body.parallel_tool_calls = parallelToolCalls === false ? false : true;
  }
}

function responsesReasoning(config: ResponsesDialectConfig, plan: RequestPlanV1, model: string) {
  const exact = mainEffortProbe(config.providerId, model);
  if (exact !== undefined) return { effort: exact };
  if (plan.controls.controlSuppression) return;
  const { reasoning } = plan.controls;
  const payload = config.reasoningPayload(reasoning, model);
  if (!reasoning || config.providerId === "meta" || config.providerId === "sarvam") return payload;
  if (!hasMainEffortKnowledge(config.providerId, model)) return payload;
  if (!reasoning.enabled && mainEffortVerdict(config.providerId, model, "none") === false) return payload;
  return { ...payload, effort: reasoning.enabled ? reasoning.effort : "none" };
}

function responsesTimeline(config: ResponsesDialectConfig, options: BuildResponsesBodyOptions, plan: RequestPlanV1) {
  const supportsTools = (config.providerId !== "sarvam" && !isGrokProvider(config.providerId)) ||
    (modelCatalogFacts(config.providerId, options.model)?.tools !== false && !isTextOnlyModel(config.providerId, options.model));
  const { messages } = plan.timeline;
  const boundary = instructionCount(config, plan);
  const instructions = messages.slice(0, boundary).map(({ content }) => content).filter(Boolean).join("\n\n");
  const input = toResponsesInput(
    messages.slice(boundary), plan.images.visionAccepted,
    { target: plan.replay.target, observe: options.reasoningArtifactReplayObserver }, config, supportsTools,
  );
  const tools = toResponsesTools(supportsTools ? [...plan.tools.definitions] : undefined, config.toolStrict);
  if (config.providerId === "openai" && supportsMcpSearch(config.providerId, options.model)) applyResponsesSearch(input, tools);
  return { input, tools, instructions };
}

function instructionCount(config: ResponsesDialectConfig, plan: RequestPlanV1): number {
  if (config.instructionsField === "leading-instructions") return plan.timeline.messages[0]?.role === "system" ? 1 : 0;
  if (config.instructionsField !== "instructions") return 0;
  return plan.timeline.sections.find(({ kind }) => kind === "instructions")?.messageEnd ?? 0;
}

function applyOutputControls(body: Record<string, unknown>, config: ResponsesDialectConfig, plan: RequestPlanV1) {
  if (config.maxTokensField) delete body.max_output_tokens;
  if (config.maxTokensField !== "omit") body[config.maxTokensField ?? "max_output_tokens"] = responsesMaxOutputTokens(plan);
  if (config.omitSampling) return;
  body.temperature = plan.controls.temperature;
  if (plan.controls.topP !== undefined) body.top_p = plan.controls.topP;
}

export function buildResponsesBody(config: ResponsesDialectConfig, options: BuildResponsesBodyOptions): string {
  const plan = compileRequestPlan({
    provider: config.providerId,
    model: options.model,
    messages: options.messages,
    stream: options.stream,
    endpoint: config.baseUrl,
    reasoning: options.reasoning,
    toolChoice: options.toolChoice,
    tools: options.tools,
    parallelToolCalls: options.parallelToolCalls,
    temperature: options.temperature,
    maxTokens: options.maxTokens,
  });
  const { input, tools, instructions } = responsesTimeline(config, options, plan);
  const body: Record<string, unknown> = { model: options.model, input };
  if (instructions) body.instructions = instructions;
  const context = {
    model: options.model,
    messages: options.messages,
    purpose: options.purpose,
    reasoningEnabled: Boolean(plan.controls.reasoning?.enabled),
    parallelToolCalls: options.parallelToolCalls,
  };
  Object.assign(body, config.bodyExtras(context));
  applyOutputControls(body, config, plan);
  const reasoning = responsesReasoning(config, plan, options.model);
  if (reasoning) body.reasoning = reasoning;
  if (options.stream) body.stream = true;
  applyResponsesTools(body, tools, options.parallelToolCalls, config.omitParallelToolCalls);
  if (tools && options.toolChoice !== undefined) {
    body.tool_choice = typeof options.toolChoice === "string" ? options.toolChoice : {
      type: "function",
      name: toWireName(options.toolChoice.name),
    };
  }
  return JSON.stringify(config.finalizeBody?.(body, context) ?? body);
}

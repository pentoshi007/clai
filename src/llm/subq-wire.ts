import type { ChatImage, ChatMessage, CompletionRequest, ReasoningPreference, ToolDefinition } from "../types.js";
import { portableToolHistoryMessage } from "./adapters/tool-history.js";
import { modelCatalogFacts } from "./capabilities.js";
import { modelMaxOutputTokens } from "./context-windows.js";
import { subqEffectiveEffort } from "./subq-models.js";
import type { SubqContinuation } from "./subq-history.js";

export function subqReasoningPayload(reasoning: ReasoningPreference | undefined, model: string): Record<string, unknown> | undefined {
  if (!reasoning) return undefined;
  const effort = subqEffectiveEffort(modelCatalogFacts("subq", model)?.reasoning, reasoning);
  return effort ? { effort } : undefined;
}

export function splitSubqMessages(messages: readonly ChatMessage[]): { instructions: string; history: readonly ChatMessage[] } {
  const firstInput = messages.findIndex(({ role }) => role !== "system");
  const start = firstInput < 0 ? messages.length : firstInput;
  const instructions = messages.slice(0, start).map(({ content }) => content).filter(Boolean).join("\n\n");
  const history = messages.slice(start).filter(({ role, content }) => role !== "system" || content !== "");
  return { instructions, history };
}

async function inputMessage(message: ChatMessage, attachmentPart: (attachment: ChatImage) => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  const images = message.images ?? [];
  if (message.role !== "user" || images.length === 0) {
    return { type: "message", role: message.role, content: message.content };
  }
  const content: Array<Record<string, unknown>> = [{ type: "input_text", text: message.content }];
  for (const image of images) content.push(await attachmentPart(image));
  return { type: "message", role: message.role, content };
}

async function encodeNativeResults(
  results: readonly ChatMessage[],
  attachmentPart: (attachment: ChatImage) => Promise<Record<string, unknown>>,
): Promise<Array<Record<string, unknown>>> {
  const input: Array<Record<string, unknown>> = results.map((result) => ({
    type: "function_call_output", call_id: result.toolCallId, output: result.content,
  }));
  for (const result of results) {
    if (!result.images?.length) continue;
    const note = `Attachment from tool result ${result.toolCallId}`;
    input.push(await inputMessage({ ...result, role: "user", content: note }, attachmentPart));
  }
  return input;
}

export async function subqInput(
  history: readonly ChatMessage[],
  continuation: SubqContinuation | undefined,
  attachmentPart: (attachment: ChatImage) => Promise<Record<string, unknown>>,
): Promise<string | Array<Record<string, unknown>>> {
  if (!continuation && history.length === 1 && history[0]?.role === "user" && !history[0].images?.length) return history[0].content;
  const input = continuation ? await encodeNativeResults(continuation.toolResults, attachmentPart) : [];
  for (const message of continuation?.messages ?? history) {
    input.push(await inputMessage(portableToolHistoryMessage(message), attachmentPart));
  }
  return input.length ? input : "";
}

function selectTools(request: CompletionRequest, model: string): ToolDefinition[] {
  if (request.toolChoice === "none" || modelCatalogFacts("subq", model)?.tools === false) return [];
  const tools = request.tools ?? [];
  const choice = request.toolChoice;
  if (typeof choice !== "object") return tools;
  return tools.filter(({ name, wireName }) => choice.name === name || choice.name === wireName);
}

function instructionsFor(leadingInstructions: string, request: CompletionRequest, tools: readonly ToolDefinition[]): string {
  if (tools.length === 0) return leadingInstructions;
  const instructions = [leadingInstructions];
  if (typeof request.toolChoice === "object") instructions.push(`Call the ${tools[0]!.wireName} function before giving a final answer.`);
  if (request.toolChoice === "required") instructions.push("Call a provided function before giving a final answer.");
  if (request.parallelToolCalls === false) instructions.push("Call at most one function in this response.");
  return instructions.filter(Boolean).join("\n\n");
}

function outputLimit(model: string, requested: number): number {
  const known = modelMaxOutputTokens("subq", model);
  return Math.max(16, Math.min(Math.floor(requested), known ?? Number.MAX_SAFE_INTEGER));
}

export function encodeSubqBody(
  request: CompletionRequest,
  model: string,
  stream: boolean,
  leadingInstructions: string,
  input: string | Array<Record<string, unknown>>,
  previousResponseId?: string,
): string {
  const tools = selectTools(request, model);
  const instructions = instructionsFor(leadingInstructions, request, tools);
  const reasoning = subqReasoningPayload(request.thinking, model);
  return JSON.stringify({
    model,
    ...(instructions ? { instructions } : {}),
    ...(previousResponseId ? { previous_response_id: previousResponseId } : {}),
    input,
    ...(tools.length ? { tools: tools.map(({ wireName, description, parameters }) => ({
      type: "function", name: wireName, description, parameters, strict: false,
    })) } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(request.maxTokens !== undefined ? { max_output_tokens: outputLimit(model, request.maxTokens) } : {}),
    ...(stream ? { stream: true } : {}),
  });
}

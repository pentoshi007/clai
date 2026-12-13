import { assistantMarkupText } from "../agent/parser/assistant-markup.js";
import type { ChatMessage, CompletionRequest, CompletionResult } from "../types.js";
import { ProviderError } from "./http.js";
import type { LlmProvider, ProviderAuth } from "./provider.js";
import { listSubqModels, subqConnection, withSubqModelMetadata, type SubqConnection } from "./subq-catalog.js";
import { responsesComplete, responsesStream, type ResponsesDialectConfig } from "./responses-dialect.js";
import { assertResponsesShapedData } from "./responses-shape.js";
import { META_STREAM_TERMINAL } from "./stream-terminal.js";
import { forgetSubqFiles, subqAttachmentPart } from "./subq-files.js";
import {
  findSubqContinuation,
  forgetSubqContinuation,
  rememberSubqContinuation,
  subqContinuationScope,
  type SubqContinuation,
} from "./subq-history.js";
import { SUBQ_SAVANT } from "./subq-models.js";
import { encodeSubqBody, splitSubqMessages, subqInput, subqReasoningPayload } from "./subq-wire.js";

function subqErrorCode(error: unknown, status: number, code: string): boolean {
  return error instanceof ProviderError && error.status === status &&
    (error.body?.match(/"code"\s*:\s*"([a-z_]+)"/i)?.[1] === code);
}

function subqDialect(
  connection: SubqConnection,
  model: string,
  instructions: string,
  input: Awaited<ReturnType<typeof subqInput>>,
  previousResponseId?: string,
): ResponsesDialectConfig {
  return {
    baseUrl: connection.baseUrl,
    providerId: "subq",
    displayName: "SubQ",
    artifactDialect: "openai-compatible",
    terminalPolicy: META_STREAM_TERMINAL,
    finishOnTerminalEvent: true,
    outputBudgetFromUsage: true,
    forwardSessionAffinity: false,
    redirect: "error",
    reasoningContent: true,
    buildHeaders: (_auth, accept) => ({
      "content-type": "application/json",
      accept,
      authorization: `Bearer ${connection.apiKey}`,
    }),
    reasoningPayload: (reasoning) => subqReasoningPayload(reasoning, model),
    bodyExtras: () => ({}),
    encodeBody: (request, _model, stream) => encodeSubqBody(request, model, stream, instructions, input, previousResponseId),
  };
}

function subqResult(result: CompletionResult, request: CompletionRequest): CompletionResult {
  const toolsEnabled = request.toolChoice !== "none" && Boolean(request.tools?.length);
  const toolCalls = toolsEnabled ? result.toolCalls : undefined;
  if (result.finishReason === "length" || result.finishReason === "incomplete") return { ...result, toolCalls: undefined };
  return { ...result, ...(result.toolCalls ? { toolCalls } : {}), finishReason: toolCalls?.length ? "tool_calls" : "stop" };
}

function recoverMissingInput(error: unknown, { baseUrl, apiKey }: SubqConnection, history: readonly ChatMessage[], parent: SubqContinuation | undefined): boolean {
  if (!(error instanceof ProviderError) || !error.message.includes("Provider request failed with HTTP 404")) return false;
  const missingParent = parent !== undefined && subqErrorCode(error, 404, "response_not_found");
  const missingFile = subqErrorCode(error, 404, "file_not_found") && history.some(({ images }) => images?.length);
  if (!missingParent && !missingFile) return false;
  if (parent) forgetSubqContinuation(parent);
  if (missingFile) forgetSubqFiles(baseUrl, apiKey, history);
  return true;
}

async function requestSubq(request: CompletionRequest, auth: ProviderAuth, onToken?: (token: string) => void): Promise<CompletionResult> {
  request.signal?.throwIfAborted();
  const connection = subqConnection(auth);
  const { baseUrl, apiKey } = connection;
  const model = request.model ?? SUBQ_SAVANT;
  const scope = subqContinuationScope(baseUrl, apiKey, model, request.purpose);
  const { instructions, history } = splitSubqMessages(request.messages);
  const continuation = findSubqContinuation(scope, history);
  const run = async (parent?: SubqContinuation): Promise<CompletionResult> => {
    const input = await subqInput(history, parent, (attachment) => subqAttachmentPart(baseUrl, apiKey, attachment, request.signal));
    request.signal?.throwIfAborted();
    const config = subqDialect(connection, model, instructions, input, parent?.responseId);
    return onToken
      ? responsesStream(config, request, connection, onToken, model)
      : responsesComplete(config, request, connection, model, assertResponsesShapedData);
  };
  let raw: CompletionResult;
  try {
    raw = await run(continuation);
  } catch (error) {
    if (!recoverMissingInput(error, connection, history, continuation)) throw error;
    raw = await run();
  }
  const result = subqResult(raw, request);
  const text = assistantMarkupText(result.text);
  const stored = text !== result.text && (text.trim() || result.toolCalls?.length) ? { ...result, text } : result;
  const usableParent = !(raw.toolCalls?.length && !result.toolCalls?.length);
  if (usableParent) rememberSubqContinuation(scope, history, stored);
  return result.toolCalls?.length ? stored : result;
}

export const subqProvider: LlmProvider = {
  id: "subq",
  displayName: "SubQ",
  defaultModel: SUBQ_SAVANT,
  envVar: "SUBQ_API_KEY",
  reasoningStyle: "openai",
  validateKey: (key) => /^\S{8,}$/.test(key.trim()),
  async ping(auth) {
    await listSubqModels(auth);
  },
  listModels: listSubqModels,
  withModelMetadata: withSubqModelMetadata,
  isKeyScopedError: (error) => subqErrorCode(error, 403, "model_not_allowed"),
  complete: (request, auth) => requestSubq(request, auth),
  stream: (request, auth, onToken) => requestSubq(request, auth, onToken),
};

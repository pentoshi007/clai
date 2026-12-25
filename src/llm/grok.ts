import type { CompletionRequest } from "../types.js";
import { grokConnection, listGrokModels, withGrokModelMetadata } from "./grok-catalog.js";
import { grokDialect } from "./grok-dialect.js";
import { ProviderError } from "./http.js";
import { defaultModels, type LlmProvider, type ProviderAuth } from "./provider.js";
import { responsesComplete, responsesStream } from "./responses-dialect.js";
import { assertResponsesShapedData } from "./responses-shape.js";

const DISPLAY_NAME = "Grok (xAI)";

function requestGrok(request: CompletionRequest, auth: ProviderAuth, onToken?: (token: string) => void) {
  request.signal?.throwIfAborted();
  const { apiKey, baseUrl } = grokConnection(auth);
  const model = request.model ?? defaultModels.grok;
  const config = grokDialect({ providerId: "grok", displayName: DISPLAY_NAME, baseUrl, model });
  return onToken
    ? responsesStream(config, request, { apiKey }, onToken, model)
    : responsesComplete(config, request, { apiKey }, model, assertResponsesShapedData);
}

export function isGrokModelAccessError(error: unknown): boolean {
  if (!(error instanceof ProviderError)) return false;
  if (error.status === 403) return /\bmodel_not_allowed\b/.test(error.body ?? "");
  return error.status === 404 && /does not exist or your team\b[^\n]*does not have access to it/i.test(error.body ?? error.message);
}

export const grokProvider: LlmProvider = {
  id: "grok",
  displayName: DISPLAY_NAME,
  defaultModel: defaultModels.grok,
  envVar: "XAI_API_KEY",
  reasoningStyle: "openai",
  validateKey: (key) => /^xai-[\w-]+$/.test(key.trim()),
  async ping(auth) {
    await listGrokModels(auth);
  },
  listModels: listGrokModels,
  withModelMetadata: withGrokModelMetadata,
  isKeyScopedError: isGrokModelAccessError,
  complete: (request, auth) => requestGrok(request, auth),
  stream: (request, auth, onToken) => requestGrok(request, auth, onToken),
};

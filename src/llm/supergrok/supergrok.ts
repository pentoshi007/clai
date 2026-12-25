import type { CompletionRequest, CompletionResult } from "../../types.js";
import { grokDialect } from "../grok-dialect.js";
import { isGrokModelAccessError } from "../grok.js";
import { defaultModels, type LlmProvider, type ProviderAuth } from "../provider.js";
import { SUPERGROK_DISPLAY_NAME } from "../provider-identity.js";
import { responsesComplete, responsesStream } from "../responses-dialect.js";
import { assertResponsesShapedData } from "../responses-shape.js";
import { listSupergrokModels, withSupergrokModelMetadata } from "./supergrok-catalog.js";
import { decodeSupergrokCredential } from "./supergrok-credential.js";
import { withSupergrokCredential } from "./supergrok-session.js";
import { SUPERGROK_BASE_URL, supergrokClientHeaders } from "./supergrok-transport.js";

function dialectFor(model: string) {
  return grokDialect({
    providerId: "supergrok",
    displayName: SUPERGROK_DISPLAY_NAME,
    baseUrl: SUPERGROK_BASE_URL,
    model,
    clientHeaders: supergrokClientHeaders,
  });
}

async function completeSupergrok(request: CompletionRequest, auth: ProviderAuth): Promise<CompletionResult> {
  request.signal?.throwIfAborted();
  const model = request.model ?? defaultModels.supergrok;
  return withSupergrokCredential(auth, ({ accessToken }) =>
    responsesComplete(dialectFor(model), request, { apiKey: accessToken }, model, assertResponsesShapedData));
}

async function streamSupergrok(request: CompletionRequest, auth: ProviderAuth, onToken: (token: string) => void): Promise<CompletionResult> {
  request.signal?.throwIfAborted();
  const model = request.model ?? defaultModels.supergrok;
  let emitted = false;
  const emit = (token: string) => {
    emitted = true;
    onToken(token);
  };
  return withSupergrokCredential(
    auth,
    ({ accessToken }) => responsesStream(dialectFor(model), request, { apiKey: accessToken }, emit, model),
    () => !emitted,
  );
}

export const supergrokProvider: LlmProvider = {
  id: "supergrok",
  displayName: SUPERGROK_DISPLAY_NAME,
  get defaultModel() {
    return defaultModels.supergrok;
  },
  envVar: "SUPERGROK_ACCESS_TOKEN",
  reasoningStyle: "openai",
  validateKey: (key) => decodeSupergrokCredential(key) !== undefined,
  async ping(auth) {
    await listSupergrokModels(auth);
  },
  listModels: listSupergrokModels,
  withModelMetadata: withSupergrokModelMetadata,
  isKeyScopedError: isGrokModelAccessError,
  complete: completeSupergrok,
  stream: streamSupergrok,
};

import type { CompletionRequest, CompletionResult } from "../types.js";
import {
  CHATGPT_SUBSCRIPTION_DISPLAY_NAME,
  defaultModels,
  type LlmProvider,
  type ProviderAuth,
} from "./provider.js";
import { ProviderError } from "./http.js";
import { withCodexCredential } from "./codex-credential.js";
import { codexModelRoute, codexModelsForCredential, listCodexModels } from "./codex-models.js";
import { codexConfigFor } from "./codex-config.js";
import {
  CODEX_API_BASE_URL,
  CODEX_CLIENT_VERSION,
  accountIdFromIdToken,
  codexRequestHeaders,
  decodeCodexKey,
  type CodexCredential,
} from "./codex-auth.js";
import { responsesStream } from "./responses-dialect.js";

const REQUEST_MODEL_LIST_TTL_MS = 5 * 60_000;

export { resetCodexModelCache, codexFallbackModels } from "./codex-models.js";

export const codexProvider: LlmProvider = {
  id: "codex",
  displayName: CHATGPT_SUBSCRIPTION_DISPLAY_NAME,
  reasoningStyle: "openai",
  defaultModel: defaultModels.codex,
  envVar: "CODEX_API_KEY",
  validateKey: (key: string) =>
    decodeCodexKey(key) !== undefined || accountIdFromIdToken(key) !== undefined,
  listModels: listCodexModels,
  async ping(auth: ProviderAuth): Promise<void> {
    await withCodexCredential(auth, async (credential) => {
      const response = await fetch(
        `${CODEX_API_BASE_URL}/models?client_version=${CODEX_CLIENT_VERSION}`,
        {
          headers: {
            authorization: `Bearer ${credential.accessToken}`,
            ...codexRequestHeaders(credential.accountId, {}, credential.residency),
          },
          signal: AbortSignal.timeout(15_000),
        },
      );
      if (!response.ok) {
        throw new ProviderError(
          `${CHATGPT_SUBSCRIPTION_DISPLAY_NAME} authentication failed (HTTP ${response.status}). Run \`clai auth chatgpt\` to sign in.`,
          response.status,
        );
      }
    });
  },
  complete: (request, auth) => runCodexRequest(request, auth, () => {}),
  stream: runCodexRequest,
};

async function resolveCodexModel(
  credential: CodexCredential,
  requestedModel?: string,
): Promise<string> {
  let available: readonly string[];
  try {
    available = await codexModelsForCredential(credential, REQUEST_MODEL_LIST_TTL_MS);
  } catch (error) {
    if (error instanceof ProviderError && error.status === 401) throw error;
    return requestedModel ?? defaultModels.codex;
  }
  if (requestedModel) return requestedModel;
  if (available.includes(defaultModels.codex)) {
    return defaultModels.codex;
  }
  return available[0] ?? defaultModels.codex;
}

async function runCodexRequest(
  request: CompletionRequest,
  auth: ProviderAuth,
  onToken: (token: string) => void,
): Promise<CompletionResult> {
  return withCodexCredential(auth, async (credential) => {
    const selected = await resolveCodexModel(credential, request.model);
    const { model, serviceTier } = codexModelRoute(credential, selected);
    const result = await responsesStream(
      codexConfigFor(credential, serviceTier),
      { ...request, provider: "codex", model },
      { apiKey: credential.accessToken },
      onToken,
      model,
    );
    return selected === model ? result : { ...result, model: selected };
  });
}

import { createHash } from "node:crypto";
import type {
  CompletionRequest,
  CompletionResult,
  TokenUsage,
} from "../../types.js";
import {
  defaultModels,
  type LlmProvider,
  type ProviderAuth,
} from "../provider.js";
import {
  ProviderError,
  createSseFrameAssembler,
  readJson,
  readStreamLines,
  streamIdleBudgets,
} from "../http.js";
import { observeStreamUsage } from "../operation-usage.js";
import { parseGeminiFunctionCalls } from "../adapters/gemini-tools.js";
import { fromWireName } from "../tool-protocol.js";
import { parseGeminiUsage, withReasoningObservation } from "../token-usage.js";
import {
  emitStreamReasoningArtifacts,
  emitStreamReasoningDelta,
} from "../stream-events.js";
import { requireTerminalProof } from "../stream-terminal.js";
import { markStreamEmittedBytes } from "../stream-progress.js";
import { modelListCache } from "../model-list-cache.js";
import { ingestModelCatalogEntries } from "../wire/model-catalog.js";
import { ANTIGRAVITY_DISPLAY_NAME } from "../provider-identity.js";
import {
  isAntigravityAuthFailure,
  withAntigravityCredential,
} from "./antigravity-auth.js";
import {
  AntigravityEligibilityError,
  antigravityEligibility,
} from "./antigravity-eligibility.js";
import {
  ANTIGRAVITY_DEFAULT_AUTH_METHOD,
  antigravityEmailFromUpgradeUri,
} from "./antigravity-oauth.js";
import {
  antigravityBaseModelId,
  antigravityDefaultModel,
  antigravityModelMetadata,
  parseAntigravityModelCatalog,
  type AntigravityModelCatalog,
} from "./antigravity-models.js";
import {
  ANTIGRAVITY_STREAM_TERMINAL,
  antigravityErrorFromPayload,
  antigravityReasoningArtifacts,
  antigravityRequestBody,
  antigravityRpc,
  antigravityRpcJson,
  assertAntigravityFinishReasonAllowed,
  nextAntigravityRequestIdentity,
  unwrapAntigravityResponse,
} from "./antigravity-wire.js";

interface AntigravityPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: {
    name?: string;
    args?: Record<string, unknown>;
    id?: string;
  };
}

interface AntigravityGeminiResponse {
  candidates?: Array<{
    content?: {
      parts?: AntigravityPart[] | undefined;
      role?: string | undefined;
    } | undefined;
    finishReason?: string | undefined;
  }> | undefined;
  usageMetadata?: unknown;
}

export interface AntigravityAvailableCredit {
  readonly creditType?: string | undefined;
  readonly creditAmount?: string | undefined;
  readonly minimumCreditAmountForUsage?: string | undefined;
}

export interface AntigravityAccount {
  readonly project?: string | undefined;
  readonly tierId?: string | undefined;
  readonly tierName?: string | undefined;
  readonly paidTierId?: string | undefined;
  readonly paidTierName?: string | undefined;
  readonly accountEmail?: string | undefined;
  readonly availableCredits?: readonly AntigravityAvailableCredit[] | undefined;
  readonly isWorkspaceUser?: boolean | undefined;
  readonly gcpManaged?: boolean | undefined;
  readonly eligibilityMessage?: string | undefined;
  readonly eligibilityUrl?: string | undefined;
}

const modelCache = modelListCache<string[]>("antigravity");
const accountCache = new Map<string, Promise<AntigravityAccount>>();
const MAX_ACCOUNT_CACHE = 32;

function accountKey(accessToken: string, authMethod: string): string {
  return createHash("sha256").update(`${authMethod}:${accessToken}`).digest("hex");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function creditAmount(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0) {
    return String(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return value.trim();
  return undefined;
}

function availableCredits(
  value: unknown,
): AntigravityAvailableCredit[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const credits: AntigravityAvailableCredit[] = [];
  for (const entry of value) {
    const record = asRecord(entry);
    if (!record) continue;
    const creditType = stringValue(record.creditType);
    const amount = creditAmount(record.creditAmount);
    const minimum = creditAmount(record.minimumCreditAmountForUsage);
    if (!creditType && !amount && !minimum) continue;
    credits.push({
      ...(creditType ? { creditType } : {}),
      ...(amount ? { creditAmount: amount } : {}),
      ...(minimum ? { minimumCreditAmountForUsage: minimum } : {}),
    });
  }
  return credits.length ? credits : undefined;
}

function accountFromPayload(payload: unknown): AntigravityAccount {
  const record = asRecord(payload) ?? {};
  const project = stringValue(record.cloudaicompanionProject);
  const eligibility = project ? undefined : antigravityEligibility(payload);
  const eligibilityMessage = eligibility?.message;
  const eligibilityUrl = eligibility?.verificationUrl;
  const currentTier = asRecord(record.currentTier);
  const paidTier = asRecord(record.paidTier);
  const g1Tier = asRecord(record.g1Tier);
  const tierId = stringValue(currentTier?.id);
  const tierName = stringValue(currentTier?.name);
  const paidTierId = stringValue(paidTier?.id) ?? stringValue(g1Tier?.id);
  const paidTierName = stringValue(paidTier?.name) ?? stringValue(g1Tier?.name);
  const accountEmail =
    antigravityEmailFromUpgradeUri(currentTier?.upgradeSubscriptionUri) ??
    antigravityEmailFromUpgradeUri(paidTier?.upgradeSubscriptionUri) ??
    antigravityEmailFromUpgradeUri(g1Tier?.upgradeSubscriptionUri) ??
    antigravityEmailFromUpgradeUri(record.upgradeSubscriptionUri);
  const credits =
    availableCredits(paidTier?.availableCredits) ??
    availableCredits(g1Tier?.availableCredits) ??
    availableCredits(currentTier?.availableCredits);
  return {
    ...(project ? { project } : {}),
    ...(tierId ? { tierId } : {}),
    ...(tierName ? { tierName } : {}),
    ...(paidTierId ? { paidTierId } : {}),
    ...(paidTierName ? { paidTierName } : {}),
    ...(accountEmail ? { accountEmail } : {}),
    ...(credits ? { availableCredits: credits } : {}),
    ...(record.isWorkspaceUser === true ? { isWorkspaceUser: true } : {}),
    ...(record.gcpManaged === true ? { gcpManaged: true } : {}),
    ...(eligibilityMessage ? { eligibilityMessage } : {}),
    ...(eligibilityUrl ? { eligibilityUrl } : {}),
  };
}

export function resetAntigravityAccountCache(): void {
  accountCache.clear();
}

function cacheAccount(
  accessToken: string,
  account: AntigravityAccount,
  authMethod: string,
): void {
  const key = accountKey(accessToken, authMethod);
  accountCache.set(key, Promise.resolve(account));
  while (accountCache.size > MAX_ACCOUNT_CACHE) {
    accountCache.delete(accountCache.keys().next().value!);
  }
}

export function loadAntigravityAccount(
  accessToken: string,
  authMethod: string = ANTIGRAVITY_DEFAULT_AUTH_METHOD,
): Promise<AntigravityAccount> {
  const key = accountKey(accessToken, authMethod);
  const cached = accountCache.get(key);
  if (cached) return cached;
  const task = (async () => {
    const payload = await antigravityRpcJson<unknown>(
      accessToken,
      "loadCodeAssist",
      { metadata: { ideType: "ANTIGRAVITY" } },
      { authMethod },
    );
    const account = accountFromPayload(payload);
    cacheAccount(accessToken, account, authMethod);
    return account;
  })();
  accountCache.set(key, task);
  task.catch(() => {
    const current = accountCache.get(key);
    if (current === task) accountCache.delete(key);
  });
  return task;
}

function envAntigravityProject(): string | undefined {
  return (
    stringValue(process.env.ANTIGRAVITY_PROJECT) ??
    stringValue(process.env.GOOGLE_CLOUD_PROJECT)
  );
}

async function loadAntigravityAccountOrUndefined(
  accessToken: string,
  authMethod: string,
): Promise<AntigravityAccount | undefined> {
  try {
    return await loadAntigravityAccount(accessToken, authMethod);
  } catch (error) {
    if (isAntigravityAuthFailure(error)) throw error;
    return undefined;
  }
}

function antigravityEligibilityError(
  account: AntigravityAccount | undefined,
): AntigravityEligibilityError | undefined {
  return account?.eligibilityMessage
    ? new AntigravityEligibilityError(account.eligibilityMessage, account.eligibilityUrl)
    : undefined;
}

export async function resolveAntigravityProject(
  accessToken: string,
  authMethod: string = ANTIGRAVITY_DEFAULT_AUTH_METHOD,
): Promise<string | undefined> {
  const account = await loadAntigravityAccountOrUndefined(accessToken, authMethod);
  return account?.project ?? envAntigravityProject();
}

async function requireAntigravityProject(
  accessToken: string,
  authMethod: string = ANTIGRAVITY_DEFAULT_AUTH_METHOD,
): Promise<string> {
  const account = await loadAntigravityAccountOrUndefined(accessToken, authMethod);
  const project = account?.project ?? envAntigravityProject();
  if (project) return project;
  const eligibilityError = antigravityEligibilityError(account);
  if (eligibilityError) throw eligibilityError;
  throw new ProviderError(
    "Your Google account has no Antigravity project. Sign in with a Google account that has Antigravity access (or import the Antigravity CLI login with `clai auth antigravity --import`), or set ANTIGRAVITY_PROJECT to a Google Cloud project with the Cloud AI Companion API enabled.",
    403,
  );
}

async function fetchAntigravityModelsPayload(
  accessToken: string,
  authMethod: string = ANTIGRAVITY_DEFAULT_AUTH_METHOD,
): Promise<unknown> {
  const account = await loadAntigravityAccountOrUndefined(accessToken, authMethod);
  const project = account?.project ?? envAntigravityProject();
  const eligibilityError = project ? undefined : antigravityEligibilityError(account);
  if (eligibilityError) throw eligibilityError;
  return antigravityRpcJson<unknown>(
    accessToken,
    "fetchAvailableModels",
    project ? { project } : {},
    { authMethod },
  );
}

async function loadAntigravityCatalog(
  accessToken: string,
  authMethod: string = ANTIGRAVITY_DEFAULT_AUTH_METHOD,
): Promise<AntigravityModelCatalog> {
  const cached = modelCache.fresh();
  if (cached) return { listed: cached, metadata: [], catalogEntries: [] };
  const payload = await fetchAntigravityModelsPayload(accessToken, authMethod);
  const catalog = parseAntigravityModelCatalog(payload);
  ingestModelCatalogEntries("antigravity", catalog.catalogEntries);
  modelCache.store(catalog.listed);
  return catalog;
}

async function resolveAntigravityModel(
  accessToken: string,
  requested: string | undefined,
  authMethod: string = ANTIGRAVITY_DEFAULT_AUTH_METHOD,
): Promise<string> {
  const catalog = await loadAntigravityCatalog(accessToken, authMethod).catch(() => undefined);
  const model = requested?.trim() || antigravityDefaultModel();
  if (!catalog) return model;
  if (
    catalog.listed.includes(model) ||
    catalog.listed.includes(antigravityBaseModelId(model)) ||
    antigravityModelMetadata(model).live === true
  ) {
    return model;
  }
  return antigravityDefaultModel();
}

function parseCompleteResult(payload: unknown, model: string): CompletionResult {
  const data = unwrapAntigravityResponse(payload) as AntigravityGeminiResponse;
  const parts = data.candidates?.[0]?.content?.parts ?? [];
  const parsed = parseGeminiFunctionCalls(parts);
  const reasoningArtifacts = antigravityReasoningArtifacts(
    model,
    parsed.reasoningParts,
  );
  if (!parsed.text && parsed.toolCalls.length === 0) {
    assertAntigravityFinishReasonAllowed(data.candidates?.[0]?.finishReason);
    throw new ProviderError("Antigravity completed without a visible answer.");
  }
  const usage = withReasoningObservation(
    parseGeminiUsage(data.usageMetadata),
    parsed.reasoningParts.length > 0,
  );
  const finishReason = data.candidates?.[0]?.finishReason;
  return {
    text: parsed.text,
    provider: "antigravity",
    model,
    api: "gemini-generate-content",
    ...(parsed.toolCalls.length ? { toolCalls: parsed.toolCalls } : {}),
    ...(reasoningArtifacts ? { reasoningArtifacts } : {}),
    ...(finishReason
      ? { finishReason }
      : parsed.toolCalls.length
        ? { finishReason: "tool_calls" }
        : {}),
    ...(usage ? { usage } : {}),
  };
}

export const antigravityProvider: LlmProvider = {
  id: "antigravity",
  displayName: ANTIGRAVITY_DISPLAY_NAME,
  get defaultModel() {
    return defaultModels.antigravity;
  },
  envVar: "ANTIGRAVITY_API_KEY",
  validateKey: (key: string) => key.trim().length >= 20,
  async listModels(auth: ProviderAuth): Promise<string[]> {
    return withAntigravityCredential(auth, async (credential) => {
      const catalog = await loadAntigravityCatalog(
        credential.accessToken,
        credential.authMethod,
      );
      return catalog.listed;
    });
  },
  async ping(auth: ProviderAuth): Promise<void> {
    await withAntigravityCredential(auth, async (credential) => {
      const payload = await antigravityRpcJson<unknown>(
        credential.accessToken,
        "loadCodeAssist",
        { metadata: { ideType: "ANTIGRAVITY" } },
        { authMethod: credential.authMethod },
      );
      if (!asRecord(payload)) {
        throw new ProviderError("Antigravity did not return account details.", 502);
      }
      const account = accountFromPayload(payload);
      cacheAccount(credential.accessToken, account, credential.authMethod);
      const eligibilityError = antigravityEligibilityError(account);
      if (eligibilityError) throw eligibilityError;
    });
  },
  async complete(
    request: CompletionRequest,
    auth: ProviderAuth,
    onStatus?: ((message: string) => void) | undefined,
  ): Promise<CompletionResult> {
    return withAntigravityCredential(
      auth,
      async (credential) => {
        const model = await resolveAntigravityModel(
          credential.accessToken,
          request.model,
          credential.authMethod,
        );
        const project = await requireAntigravityProject(
          credential.accessToken,
          credential.authMethod,
        );
        const body = antigravityRequestBody(request, {
          stream: false,
          project,
          model,
          identity: nextAntigravityRequestIdentity(),
        });
        const response = await antigravityRpc(
          credential.accessToken,
          "generateContent",
          body,
          {
            generation: true,
            signal: request.signal,
            authMethod: credential.authMethod,
          },
        );
        const payload = await readJson<unknown>(response, request.signal);
        const error = antigravityErrorFromPayload(payload);
        if (error) throw error;
        return parseCompleteResult(payload, model);
      },
      onStatus,
    );
  },
  async stream(
    request: CompletionRequest,
    auth: ProviderAuth,
    onToken: (token: string) => void,
    onStatus?: ((message: string) => void) | undefined,
  ): Promise<CompletionResult> {
    let emittedChars = 0;
    try {
      return await withAntigravityCredential(
        auth,
        async (credential) => {
          const model = await resolveAntigravityModel(
            credential.accessToken,
            request.model,
            credential.authMethod,
          );
          const project = await requireAntigravityProject(
            credential.accessToken,
            credential.authMethod,
          );
          const body = antigravityRequestBody(request, {
            stream: true,
            project,
            model,
            identity: nextAntigravityRequestIdentity(),
          });
          const response = await antigravityRpc(
            credential.accessToken,
            "streamGenerateContent?alt=sse",
            body,
            {
              generation: true,
              signal: request.signal,
              authMethod: credential.authMethod,
            },
          );
          if (!response.ok) {
            await readJson<unknown>(response, request.signal);
          }
          if (!response.body) {
            throw new ProviderError("Antigravity returned no stream body.");
          }
          let full = "";
          let visible = "";
          let reasoningChars = 0;
          const collectedParts: AntigravityPart[] = [];
          let finishReason: string | undefined;
          let streamUsage: TokenUsage | undefined;
          const sseFrames = createSseFrameAssembler();
          for await (const line of readStreamLines(response, {
            signal: request.signal,
            ...streamIdleBudgets(true),
            outputProgress: () =>
              full.length + reasoningChars + collectedParts.length,
          })) {
            const payload = sseFrames.pushLine(line);
            if (payload === undefined) continue;
            if (payload === "[DONE]") break;
            let parsed: unknown;
            try {
              parsed = JSON.parse(payload);
            } catch (frameError) {
              if (frameError instanceof SyntaxError) continue;
              throw frameError;
            }
            const error = antigravityErrorFromPayload(parsed);
            if (error) throw error;
            const data = unwrapAntigravityResponse(parsed) as AntigravityGeminiResponse;
            const usage = parseGeminiUsage(data.usageMetadata);
            if (usage) streamUsage = usage;
            const candidate = data.candidates?.[0];
            if (candidate?.finishReason) finishReason = candidate.finishReason;
            for (const part of candidate?.content?.parts ?? []) {
              collectedParts.push(part);
              if (part.functionCall) {
                if (request.onToolCallDelta && part.functionCall.name) {
                  const idx =
                    collectedParts.filter(
                      (candidatePart) => candidatePart.functionCall,
                    ).length - 1;
                  const wire = part.functionCall.name;
                  request.onToolCallDelta({
                    index: idx,
                    ...(part.functionCall.id
                      ? { id: part.functionCall.id }
                      : {}),
                    name: fromWireName(wire) ?? wire,
                    argumentsBytes: JSON.stringify(
                      part.functionCall.args ?? {},
                    ).length,
                  });
                  emittedChars += 1;
                }
                continue;
              }
              if (!part.text) continue;
              if (part.thought) {
                reasoningChars += part.text.length;
                emittedChars += part.text.length;
                emitStreamReasoningDelta(request.onStreamEvent, part.text);
              } else {
                visible += part.text;
                full += part.text;
                emittedChars += part.text.length;
                onToken(part.text);
              }
            }
            if (usage) observeStreamUsage(usage);
          }
          let toolArgumentBytes = 0;
          for (const part of collectedParts) {
            if (part.functionCall) {
              toolArgumentBytes += JSON.stringify(
                part.functionCall.args ?? {},
              ).length;
            }
          }
          requireTerminalProof({
            provider: "Antigravity",
            policy: ANTIGRAVITY_STREAM_TERMINAL,
            signal: finishReason ? "finish-reason" : undefined,
            answerBytes: visible.length,
            reasoningBytes: reasoningChars,
            toolArgumentBytes,
          });
          const parsed = parseGeminiFunctionCalls(collectedParts);
          const reasoningArtifacts = antigravityReasoningArtifacts(
            model,
            parsed.reasoningParts,
          );
          emitStreamReasoningArtifacts(request.onStreamEvent, reasoningArtifacts);
          if (!visible.trim() && parsed.toolCalls.length === 0) {
            assertAntigravityFinishReasonAllowed(finishReason);
            throw new ProviderError("Antigravity completed without a visible answer.");
          }
          const usage = withReasoningObservation(
            streamUsage,
            parsed.reasoningParts.length > 0,
          );
          return {
            text: full,
            provider: "antigravity",
            model,
            api: "gemini-generate-content",
            ...(parsed.toolCalls.length
              ? { toolCalls: parsed.toolCalls }
              : {}),
            ...(reasoningArtifacts ? { reasoningArtifacts } : {}),
            ...(finishReason
              ? { finishReason }
              : parsed.toolCalls.length
                ? { finishReason: "tool_calls" }
                : {}),
            ...(usage ? { usage } : {}),
          };
        },
        onStatus,
        () => emittedChars === 0 && !request.signal?.aborted,
      );
    } catch (error) {
      throw markStreamEmittedBytes(error, emittedChars);
    }
  },
};

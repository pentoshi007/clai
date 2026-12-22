import { createHash, randomBytes, randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import type {
  ChatMessage,
  CompletionRequest,
  ReasoningArtifact,
} from "../../types.js";
import { ProviderError, readJson } from "../http.js";
import { generationFetch } from "../operation-usage.js";
import { compileRequestPlan } from "../request-plan.js";
import { currentSessionAffinity } from "../session-affinity.js";
import { firstSystemPrompt } from "../system-messages.js";
import {
  geminiToolBodyFields,
  toGeminiToolContents,
  type GeminiReasoningPart,
} from "../adapters/gemini-tools.js";
import { GEMINI_UNSIGNED_TOOL_CALL_SIGNATURE } from "../gemini-thinking.js";
import {
  createReasoningArtifact,
  createReasoningArtifactProvenance,
} from "../reasoning-artifacts.js";
import { imageCapableMessages } from "../wire/capability-errors.js";
import {
  ANTIGRAVITY_API_BASE_URL,
  ANTIGRAVITY_DEFAULT_AUTH_METHOD,
  antigravityApiHeaders,
} from "./antigravity-oauth.js";
import {
  antigravityModelMetadata,
  antigravityThinkingLevel,
  antigravityWireModel,
} from "./antigravity-models.js";
import { antigravityFetch } from "./antigravity-transport.js";

export const ANTIGRAVITY_GZIP_MIN_BYTES = 1024;
export const ANTIGRAVITY_REQUEST_AGENT_ID = "agent";

export const ANTIGRAVITY_STREAM_TERMINAL = {
  proofs: ["finish-reason"],
  naturalEofAccepted: false,
} as const;

const ANTIGRAVITY_BLOCKING_FINISH_REASONS = new Set([
  "SAFETY",
  "RECITATION",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
]);

export interface AntigravityRpcOptions {
  readonly authMethod?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly generation?: boolean | undefined;
}

export interface AntigravityRequestIdentity {
  readonly cascadeId: string;
  readonly trajectoryId: string;
  readonly sessionId: string;
  readonly sequence: number;
}

export function antigravityRpcUrl(rpc: string): string {
  return `${ANTIGRAVITY_API_BASE_URL}/v1internal:${rpc}`;
}

export function encodeAntigravityRequestBody(body: string): {
  readonly body: BodyInit;
  readonly headers: Record<string, string>;
} {
  if (Buffer.byteLength(body, "utf8") < ANTIGRAVITY_GZIP_MIN_BYTES) {
    return { body, headers: {} };
  }
  return {
    body: new Uint8Array(gzipSync(body)) as BodyInit,
    headers: { "Content-Encoding": "gzip" },
  };
}

export async function antigravityRpc(
  accessToken: string,
  rpc: string,
  payload: unknown,
  options: AntigravityRpcOptions = {},
): Promise<Response> {
  const encoded = encodeAntigravityRequestBody(JSON.stringify(payload));
  const headers = {
    ...antigravityApiHeaders(accessToken, options.authMethod ?? ANTIGRAVITY_DEFAULT_AUTH_METHOD),
    ...encoded.headers,
  };
  const init: RequestInit = {
    method: "POST",
    headers,
    body: encoded.body,
    signal: options.signal ?? null,
  };
  if (options.generation) {
    return generationFetch(antigravityRpcUrl(rpc), init, false, antigravityFetch);
  }
  return antigravityFetch(antigravityRpcUrl(rpc), init);
}

export async function antigravityRpcJson<T>(
  accessToken: string,
  rpc: string,
  payload: unknown,
  options: AntigravityRpcOptions = {},
): Promise<T> {
  const response = await antigravityRpc(accessToken, rpc, payload, options);
  return readJson<T>(response, options.signal);
}

function deterministicUuid(seed: string): string {
  const hex = createHash("sha256").update(seed).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function deterministicSessionId(seed: string): string {
  const digest = createHash("sha256").update(seed).digest();
  return digest.readBigInt64BE(0).toString();
}

function randomSessionId(): string {
  const bytes = randomBytes(8);
  return bytes.readBigInt64BE(0).toString();
}

interface StoredIdentity {
  readonly cascadeId: string;
  readonly trajectoryId: string;
  readonly sessionId: string;
  sequence: number;
}

const identities = new Map<string, StoredIdentity>();

function identityKey(): string {
  return currentSessionAffinity() ?? "ephemeral";
}

function identityFor(key: string): StoredIdentity {
  let identity = identities.get(key);
  if (identity) return identity;
  if (key === "ephemeral") {
    identity = {
      cascadeId: randomUUID(),
      trajectoryId: randomUUID(),
      sessionId: randomSessionId(),
      sequence: 0,
    };
  } else {
    identity = {
      cascadeId: deterministicUuid(`clai-antigravity:${key}:cascade`),
      trajectoryId: deterministicUuid(`clai-antigravity:${key}:trajectory`),
      sessionId: deterministicSessionId(`clai-antigravity:${key}:session`),
      sequence: 0,
    };
  }
  identities.set(key, identity);
  while (identities.size > 64) {
    identities.delete(identities.keys().next().value!);
  }
  return identity;
}

export function nextAntigravityRequestIdentity(): AntigravityRequestIdentity {
  const identity = identityFor(identityKey());
  const sequence = identity.sequence;
  identity.sequence = sequence + 1;
  return {
    cascadeId: identity.cascadeId,
    trajectoryId: identity.trajectoryId,
    sessionId: identity.sessionId,
    sequence,
  };
}

export function resetAntigravityRequestIdentities(): void {
  identities.clear();
}

export function antigravityRequestBody(
  request: CompletionRequest,
  options: {
    readonly stream: boolean;
    readonly project: string;
    readonly model: string;
    readonly identity: AntigravityRequestIdentity;
  },
): Record<string, unknown> {
  const { model } = options;
  const plan = compileRequestPlan({
    provider: "antigravity",
    model,
    messages: request.messages,
    stream: options.stream,
    endpoint: ANTIGRAVITY_API_BASE_URL,
    reasoning: request.thinking,
    tools: request.tools,
    toolChoice: request.toolChoice,
    temperature: request.temperature,
    maxTokens: request.maxTokens,
  });
  const wireModel = antigravityWireModel(model, plan.controls.reasoning);
  const contents = antigravityContents(plan.timeline.messages, wireModel, request, plan.replay.target);
  const systemText = firstSystemPrompt([...plan.timeline.messages]);
  const metadata = antigravityModelMetadata(wireModel);
  const maxOutputTokens = plan.controls.requestedMaxTokens ?? metadata.maxOutputTokens;
  const generationConfig: Record<string, unknown> = {
    ...(plan.controls.temperature !== undefined
      ? { temperature: plan.controls.temperature }
      : {}),
    ...(plan.controls.topP !== undefined ? { topP: plan.controls.topP } : {}),
    maxOutputTokens,
    thinkingConfig: {
      includeThoughts: true,
      thinkingLevel: antigravityThinkingLevel(wireModel, plan.controls.reasoning),
    },
  };
  const tools = plan.tools.definitions.length > 0
    ? geminiToolBodyFields({
        tools: [...plan.tools.definitions],
        toolChoice: plan.tools.choice,
      })
    : undefined;
  if (tools && (plan.tools.choice === undefined || plan.tools.choice === "auto")) {
    delete tools.toolConfig;
  }
  const labels: Record<string, string> = {
    cascade_id: options.identity.cascadeId,
    last_step_index: String(options.identity.sequence * 2),
    ...(metadata.modelEnum ? { model_enum: metadata.modelEnum } : {}),
    request_id: `${options.identity.trajectoryId}-${options.identity.sequence}`,
    root_cascade_id: options.identity.cascadeId,
    trajectory_id: options.identity.trajectoryId,
    trajectory_source: "CORTEX_TRAJECTORY_SOURCE_CLI",
    used_claude: "false",
    used_claude_conservative: "false",
    used_non_gemini_model: "false",
  };
  const inner: Record<string, unknown> = {
    contents,
    ...(systemText
      ? { systemInstruction: { role: "user", parts: [{ text: systemText }] } }
      : {}),
    ...(tools ?? {}),
    labels,
    generationConfig,
    sessionId: options.identity.sessionId,
  };
  const step = options.identity.sequence * 2 + 1;
  return {
    project: options.project,
    requestId: `agent/${options.identity.cascadeId}/${Date.now()}/${options.identity.trajectoryId}/${step}`,
    request: inner,
    model: wireModel,
    userAgent: "antigravity",
    requestType: ANTIGRAVITY_REQUEST_AGENT_ID,
  };
}

function antigravityContents(
  messages: readonly ChatMessage[],
  model: string,
  request: CompletionRequest,
  replayTarget: NonNullable<Parameters<typeof toGeminiToolContents>[1]>["target"],
): Array<{ role: "user" | "model"; parts: Array<Record<string, unknown>> }> {
  const contents = toGeminiToolContents(
    imageCapableMessages("antigravity", model, [...messages]),
    {
      target: replayTarget,
      observe: request.onReasoningArtifactReplayDecision,
    },
    { unsignedToolCallSignature: GEMINI_UNSIGNED_TOOL_CALL_SIGNATURE },
  ) as Array<{ role: "user" | "model"; parts: Array<Record<string, unknown>> }>;
  return contents.map((content) => {
    const allFunctionResponses =
      content.parts.length > 0 &&
      content.parts.every((part) => "functionResponse" in part);
    return allFunctionResponses
      ? { role: "model" as const, parts: content.parts }
      : { role: content.role, parts: content.parts };
  });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function antigravityErrorFromPayload(payload: unknown): ProviderError | undefined {
  const record = asRecord(payload);
  if (!record) return undefined;
  const raw = record.error ?? asRecord(record.response)?.error;
  if (raw === undefined || raw === null) return undefined;
  let code: number | undefined;
  let message = "";
  let status = "";
  if (typeof raw === "string") {
    message = raw;
  } else {
    const error = asRecord(raw);
    if (error) {
      if (typeof error.code === "number") code = error.code;
      if (typeof error.message === "string") message = error.message;
      if (typeof error.status === "string") status = error.status;
    }
  }
  const detail = [code !== undefined ? String(code) : undefined, status || undefined, message || undefined]
    .filter(Boolean)
    .join(" ");
  return new ProviderError(
    `Antigravity stream error${detail ? `: ${detail}` : ""}`,
    code,
  );
}

export function unwrapAntigravityResponse(payload: unknown): Record<string, unknown> {
  const record = asRecord(payload);
  if (!record) return {};
  const inner = asRecord(record.response);
  return inner ?? record;
}

export function assertAntigravityFinishReasonAllowed(
  finishReason: string | undefined,
): void {
  if (!finishReason) return;
  if (!ANTIGRAVITY_BLOCKING_FINISH_REASONS.has(finishReason.toUpperCase())) return;
  throw new ProviderError(
    `Antigravity blocked the response (finishReason=${finishReason}). Try another provider with /provider, or rephrase the request.`,
  );
}

export function antigravityReasoningArtifacts(
  model: string,
  parts: readonly GeminiReasoningPart[],
): ReasoningArtifact[] | undefined {
  const provenance = createReasoningArtifactProvenance({
    provider: "antigravity",
    model,
    dialect: "gemini-generate-content",
    endpoint: ANTIGRAVITY_API_BASE_URL,
  });
  const artifacts = parts.map((part) => {
    const boundToTool = part.toolCallIndex !== undefined;
    return createReasoningArtifact({
      kind: part.kind === "thought" ? "plaintext" : "thought-signature",
      raw: part.raw,
      ...(part.displaySummary ? { displaySummary: part.displaySummary } : {}),
      provenance,
      replay: boundToTool
        ? { scope: "tool-turn", persistence: "tool-turn" }
        : { scope: "none", persistence: "never" },
      position: {
        sequence: part.sequence,
        placement: boundToTool
          ? part.kind === "thought-signature"
            ? "on-tool-call"
            : "before-tool-call"
          : "assistant",
        ...(boundToTool ? { toolCallIndex: part.toolCallIndex } : {}),
      },
    });
  });
  return artifacts.length ? artifacts : undefined;
}

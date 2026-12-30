import { afterEach, describe, expect, it, vi } from "vitest";

import { resetReasoningKnowledge } from "../../src/llm/capabilities.js";
import { encodeKiroKey, refreshKiroToken } from "../../src/llm/kiro-auth.js";
import { kiroFeatureKey } from "../../src/llm/kiro-features.js";
import {
  buildKiroRequestBody,
  kiroProvider,
  resetKiroModelCacheForTesting,
} from "../../src/llm/kiro.js";
import type { LlmProvider } from "../../src/llm/provider.js";
import { preflightEffort } from "../../src/llm/routing/attempt-request.js";
import { tryStreamOnce } from "../../src/llm/routing/attempt-stream.js";
import { resetEffortPreflightForTesting } from "../../src/llm/wire/effort-preflight.js";
import type { ChatMessage, CompletionRequest } from "../../src/types.js";
import {
  encodeKiroFrame,
  installKiroFetch,
  isKiroCatalogRequest,
  isKiroFeatureConfigRequest,
  kiroCatalogResponse,
  kiroCreateResponseText,
  kiroFeatureConfigResponse,
  kiroStreamResponse,
  requestBody,
} from "../helpers/kiro-fixtures.js";

const PROFILE_ARN = "arn:aws:codewhisperer:us-east-1:1:profile/p";
const KEY = encodeKiroKey({
  accessToken: "tok",
  authMethod: "google",
  region: "us-east-1",
  profileArn: PROFILE_ARN,
});
const MODEL = "claude-sonnet-5.6";
const CATALOG = [{
  modelId: MODEL,
  additionalModelRequestFieldsSchema: {
    type: "object",
    properties: {
      thinking: {
        type: "object",
        properties: { type: { type: "string", enum: ["adaptive", "disabled"] } },
      },
      output_config: {
        type: "object",
        properties: {
          effort: { type: "string", enum: ["low", "medium", "high", "xhigh", "max"], default: "medium" },
        },
      },
    },
  },
}];
const ANSWER = encodeKiroFrame({ ":event-type": "assistantResponseEvent" }, { content: "ok" });

interface Sent {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

function serve(
  frames: readonly Buffer[] = [ANSWER],
  features: Response = kiroFeatureConfigResponse(false),
): Sent[] {
  const sent: Sent[] = [];
  installKiroFetch(async (input, init) => {
    if (isKiroCatalogRequest(input, init)) return kiroCatalogResponse(CATALOG);
    if (isKiroFeatureConfigRequest(init)) return features.clone();
    sent.push({ url: String(input), headers: new Headers(init?.headers), body: requestBody(init) });
    return kiroStreamResponse(frames);
  });
  return sent;
}

function ask(extra: Partial<CompletionRequest> = {}): CompletionRequest {
  return { model: MODEL, messages: [{ role: "user", content: "hi" }], ...extra };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetKiroModelCacheForTesting();
  resetReasoningKnowledge();
  resetEffortPreflightForTesting();
});

describe("kiro-cli 3.14.0 parity", () => {
  it("delivers a selected max effort to Kiro through the routing layer", async () => {
    const sent = serve();

    await tryStreamOnce(
      kiroProvider,
      "kiro",
      ask({ thinking: { enabled: true, effort: "max" } }),
      MODEL,
      { apiKey: KEY },
      () => {},
      () => {},
      "initial",
    );

    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("https://runtime.us-east-1.kiro.dev/");
    expect(sent[0]!.body.additionalModelRequestFields).toEqual({
      output_config: { effort: "max" },
      thinking: { type: "adaptive" },
    });
  });

  it("sends the CLI runtime headers and body order", async () => {
    const sent = serve();

    await kiroProvider.complete(ask(), { apiKey: KEY });
    await kiroProvider.complete(ask(), { apiKey: "ksk-raw-api-key" });

    const { headers, body } = sent[0]!;
    expect(headers.get("x-amz-target")).toBe("KiroRuntimeService.GenerateAssistantResponse");
    expect(headers.get("x-amzn-kiro-client-attribution")).toBe("kiro-cli");
    expect(headers.get("x-amzn-kiro-mode-identifier")).toBe("default-v2");
    expect(headers.get("x-amzn-kiro-fallback")).toBe("0;max=0");
    expect(headers.get("amz-sdk-request")).toBe("attempt=1; max=3");
    expect(headers.get("user-agent")).toContain(" m/N KiroCLI/3.14.0 KAS/0.66.182 os/");
    expect(headers.get("authorization")).toBe("Bearer tok");
    expect(headers.get("tokentype")).toBeNull();
    expect(headers.get("x-amzn-kiro-profile")).toBeNull();
    expect(headers.get("x-amzn-kiro-origin")).toBeNull();
    expect(sent[1]!.headers.get("tokentype")).toBe("API_KEY");
    expect(Object.keys(body)).toEqual([
      "conversationState",
      "profileArn",
      "agentMode",
      "additionalModelRequestFields",
    ]);
    expect(body.profileArn).toBe(PROFILE_ARN);
    expect(body.agentMode).toBe("default-v2");
    expect((body.conversationState as { conversationId: string }).conversationId).toMatch(/^sess_/);
  });

  it("sends the model default effort when thinking is not configured", async () => {
    const sent = serve();

    await kiroProvider.complete(ask(), { apiKey: KEY });
    await kiroProvider.complete(ask({ model: `${MODEL}-thinking` }), { apiKey: KEY });

    expect(sent.map(({ body }) => body.additionalModelRequestFields)).toEqual([
      { output_config: { effort: "medium" }, thinking: { type: "adaptive" } },
      { output_config: { effort: "medium" }, thinking: { type: "adaptive" } },
    ]);
  });

  it("uses the CLI feature key to gate CreateResponse", () => {
    expect(kiroFeatureKey("create_response_api")).toMatch(/^8242f5d7/);
  });

  it("keeps auxiliary calls on GenerateAssistantResponse unless their flag is set", async () => {
    const sent = serve([ANSWER], kiroFeatureConfigResponse(false, {
      create_response_api: "create_response",
    }));

    await kiroProvider.complete(ask({ purpose: "compaction" }), { apiKey: KEY });

    expect(sent[0]!.url).toBe("https://runtime.us-east-1.kiro.dev/");
  });

  it("moves the system prompt to the dedicated field when Kiro enables injection", async () => {
    const sent = serve([ANSWER], kiroFeatureConfigResponse(false, { system_field_injection: true }));
    const messages: ChatMessage[] = [
      { role: "system", content: "SYSTEM" },
      { role: "user", content: "hi" },
    ];

    await kiroProvider.complete(ask({ messages }), { apiKey: KEY });

    expect(sent[0]!.body.systemPrompt).toBe("SYSTEM");
    expect((sent[0]!.body.conversationState as { history: unknown[] }).history).toEqual([]);
  });

  it("retries the feature config after a failed fetch instead of caching it", async () => {
    let featureRequests = 0;
    const urls: string[] = [];
    installKiroFetch(async (input, init) => {
      if (isKiroCatalogRequest(input, init)) return kiroCatalogResponse(CATALOG);
      if (isKiroFeatureConfigRequest(init)) {
        featureRequests += 1;
        if (featureRequests === 1) throw new TypeError("offline");
        return kiroFeatureConfigResponse(true);
      }
      urls.push(String(input));
      return String(input).endsWith("/v1/responses")
        ? kiroCreateResponseText("ok")
        : kiroStreamResponse([ANSWER]);
    });

    await kiroProvider.complete(ask(), { apiKey: KEY });
    await kiroProvider.complete(ask(), { apiKey: KEY });

    expect(urls).toEqual([
      "https://runtime.us-east-1.kiro.dev/",
      "https://runtime.us-east-1.kiro.dev/v1/responses",
    ]);
  });

  it.each([
    ["throttlingError", 429],
    ["validationError", 400],
    ["serviceUnavailableError", 503],
    ["error", 502],
  ])("surfaces an in-stream %s as HTTP %i", async (eventType, status) => {
    serve([encodeKiroFrame(
      { ":event-type": eventType },
      { message: "boom", retryAfterMilliseconds: 1500 },
    )]);

    await expect(kiroProvider.complete(ask(), { apiKey: KEY }))
      .rejects.toMatchObject({ status, retryAfterSeconds: 2 });
  });

  it("adds cache reads and writes to the uncached input count", async () => {
    serve([ANSWER, encodeKiroFrame({ ":event-type": "metadataEvent" }, {
      tokenUsage: {
        uncachedInputTokens: 10,
        cacheReadInputTokens: 80,
        cacheWriteInputTokens: 20,
        outputTokens: 5,
      },
    })]);

    const result = await kiroProvider.complete(ask(), { apiKey: KEY });

    expect(result.usage).toMatchObject({
      promptTokens: 110,
      completionTokens: 5,
      cachedPromptTokens: 80,
      cacheCreationTokens: 20,
    });
  });

  it("keeps one continuation id per user turn", () => {
    const messages: ChatMessage[] = [{ role: "user", content: "find it" }];
    const toolLoop: ChatMessage[] = [
      ...messages,
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "a", args: {} }] },
      { role: "tool", toolCallId: "c1", content: "done" },
    ];
    const nextTurn: ChatMessage[] = [...toolLoop, { role: "user", content: "again" }];
    const continuation = (turns: ChatMessage[]) => {
      const body = buildKiroRequestBody(
        { model: MODEL, messages: turns },
        { accessToken: "tok", authMethod: "google" },
        MODEL,
        false,
        false,
      );
      return (body.conversationState as { agentContinuationId: string }).agentContinuationId;
    };

    expect(continuation(toolLoop)).toBe(continuation(messages));
    expect(continuation(nextTurn)).not.toBe(continuation(messages));
  });

  it("never spends extra Kiro requests probing efforts", async () => {
    const complete = vi.fn(async () => ({ text: "ok", finishReason: "stop" }));

    await preflightEffort({
      provider: { id: "kiro", complete } as unknown as LlmProvider,
      providerId: "kiro",
      model: "claude-sonnet-4.5-thinking",
      request: ask({
        model: "claude-sonnet-4.5-thinking",
        thinking: { enabled: true, effort: "high" },
      }),
      auth: { apiKey: KEY },
      onStatus: undefined,
    });

    expect(complete).not.toHaveBeenCalled();
  });

  it("refreshes social tokens with the CLI auth headers", async () => {
    let sent: { headers: Headers; body: Record<string, unknown> } | undefined;
    installKiroFetch(async (_input, init) => {
      sent = { headers: new Headers(init?.headers), body: requestBody(init) };
      return new Response(JSON.stringify({ accessToken: "next", expiresIn: 3600 }), { status: 200 });
    });

    await refreshKiroToken("aorAAAAAG-refresh", { authMethod: "google" });

    expect(sent!.headers.get("user-agent")).toBe("Kiro-CLI");
    expect(sent!.headers.get("accept")).toBe("*/*");
    expect(sent!.headers.get("accept-encoding")).toBe("gzip");
    expect(sent!.body).toEqual({ refreshToken: "aorAAAAAG-refresh" });
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { antigravityProvider } from "../src/llm/antigravity/antigravity.js";
import { resetAntigravityRequestIdentities } from "../src/llm/antigravity/antigravity-wire.js";
import { resetAntigravityModelCatalog } from "../src/llm/antigravity/antigravity-models.js";
import { invalidateModelLists } from "../src/llm/model-list-cache.js";
import { withSessionAffinity } from "../src/llm/session-affinity.js";
import { streamEmittedBytes } from "../src/llm/stream-progress.js";
import { appendProviderKey, getProviderKeys, unsetProviderSecret } from "../src/store/keys.js";
import type { ProviderStreamEvent } from "../src/types.js";
import {
  antigravityAuth as auth,
  antigravityRequest as request,
  jsonResponse,
  LOADED_ACCOUNT as loadedAccount,
  parseSentBody as parseBody,
  sseResponse,
  TOOL,
  wrappedSse,
} from "./helpers/antigravity-fixtures.js";

beforeEach(() => {
  resetAntigravityRequestIdentities();
  resetAntigravityModelCatalog();
  invalidateModelLists("antigravity");
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await unsetProviderSecret("antigravity");
});

describe("antigravity provider complete", () => {
  it("calls loadCodeAssist then v1internal:generateContent with the agy envelope", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        if (url.endsWith("/v1internal:loadCodeAssist")) {
          return jsonResponse(loadedAccount);
        }
        return jsonResponse({
          response: {
            candidates: [
              {
                content: { role: "model", parts: [{ text: "hello back" }] },
                finishReason: "STOP",
              },
            ],
            usageMetadata: {
              promptTokenCount: 1234,
              candidatesTokenCount: 56,
              totalTokenCount: 1290,
              cachedContentTokenCount: 1000,
              thoughtsTokenCount: 12,
            },
            modelVersion: "gemini-4-helium",
            responseId: "resp-1",
          },
          traceId: "trace-1",
          metadata: {},
        });
      }),
    );

    const result = await withSessionAffinity("antigravity-complete", () =>
      antigravityProvider.complete(request(), auth("ya29.antigravity-test-token-000001")),
    );

    expect(calls.map((call) => call.url)).toEqual([
      "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
      "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
      "https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
    ]);
    expect(parseBody(calls[0]!.init)).toEqual({ metadata: { ideType: "ANTIGRAVITY" } });
    const loadHeaders = calls[0]!.init.headers as Record<string, string>;
    expect(loadHeaders["Content-Encoding"]).toBeUndefined();
    expect(loadHeaders["X-Aicode-Account-Track"]).toBe("consumer");
    const modelsHeaders = calls[1]!.init.headers as Record<string, string>;
    expect(modelsHeaders["X-Aicode-Account-Track"]).toBe("consumer");
    expect(calls[2]!.init.headers).toEqual({
      "User-Agent": expect.stringMatching(
        /^antigravity\/cli\/1\.6\.2 \(aidev_client; os_type=.+; arch=.+; cl=1050352594; auth_method=consumer\)$/,
      ),
      "Content-Type": "application/json",
      Authorization: "Bearer ya29.antigravity-test-token-000001",
      "X-Aicode-Account-Track": "consumer",
    });
    const body = parseBody(calls[2]!.init) as Record<string, unknown>;
    expect(body.project).toBe("proj-live");
    expect(body.model).toBe("gemini-helium-high");
    expect(body.request).toMatchObject({
      generationConfig: {
        maxOutputTokens: 262_144,
        thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" },
      },
    });

    expect(result).toMatchObject({
      text: "hello back",
      provider: "antigravity",
      model: "gemini-helium-high",
      api: "gemini-generate-content",
      finishReason: "STOP",
      usage: {
        promptTokens: 1234,
        completionTokens: 68,
        totalTokens: 1290,
        cachedPromptTokens: 1000,
        reasoningTokens: 12,
        exact: true,
      },
    });
  });

  it("sends the stored auth method on every RPC", async () => {
    const token = "ya29.antigravity-business-token-0001";
    await appendProviderKey("antigravity", token, { authMethod: "business" });
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        if (url.endsWith("/v1internal:loadCodeAssist")) return jsonResponse(loadedAccount);
        if (url.endsWith("/v1internal:fetchAvailableModels")) return jsonResponse({ models: {} });
        return jsonResponse({
          response: {
            candidates: [
              {
                content: { role: "model", parts: [{ text: "ok" }] },
                finishReason: "STOP",
              },
            ],
          },
        });
      }),
    );
    await antigravityProvider.complete(request(), auth(token));
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      const headers = call.init.headers as Record<string, string>;
      expect(headers["X-Aicode-Account-Track"]).toBe("business");
      expect(headers["User-Agent"]).toMatch(/auth_method=business\)$/);
    }
  });

  it("parses thoughts and tool calls from a wrapped response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/v1internal:loadCodeAssist")) return jsonResponse(loadedAccount);
        return jsonResponse({
          response: {
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    { text: "weighing two options", thought: true },
                    { text: "final answer" },
                    {
                      functionCall: { name: "fs_read", args: { path: "docs/example.md" }, id: "call_1" },
                      thoughtSignature: "sig_123",
                    },
                  ],
                },
                finishReason: "STOP",
              },
            ],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
          },
        });
      }),
    );

    const result = await antigravityProvider.complete(
      request({ tools: [TOOL], toolChoice: "auto", maxTokens: 512 }),
      auth("ya29.antigravity-test-token-000002"),
    );

    expect(result.text).toBe("final answer");
    expect(result.toolCalls).toEqual([
      {
        id: "call_1",
        name: "fs.read",
        args: { path: "docs/example.md" },
        thoughtSignature: "sig_123",
      },
    ]);
    expect(result.reasoningArtifacts?.map((artifact) => artifact.kind)).toEqual([
      "plaintext",
      "thought-signature",
    ]);
    expect(result.reasoningArtifacts?.[0]).toMatchObject({
      provenance: {
        provider: "antigravity",
        model: "gemini-helium-high",
        dialect: "gemini-generate-content",
      },
      position: { placement: "before-tool-call", toolCallIndex: 0 },
    });
    expect(result.usage).toMatchObject({
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      exact: true,
    });
  });

  it("propagates HTTP errors from the API", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/v1internal:loadCodeAssist")) return jsonResponse(loadedAccount);
        return jsonResponse(
          { error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" } },
          404,
        );
      }),
    );
    await expect(
      antigravityProvider.complete(
        request({ model: "not-a-model" }),
        auth("ya29.antigravity-test-token-000003"),
      ),
    ).rejects.toMatchObject({
      status: 404,
      message: expect.stringContaining("Requested entity was not found."),
    });
  });

  it("rejects a completion with no visible answer", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/v1internal:loadCodeAssist")) return jsonResponse(loadedAccount);
        return jsonResponse({
          response: {
            candidates: [
              {
                content: { role: "model", parts: [{ text: "hidden", thought: true }] },
                finishReason: "STOP",
              },
            ],
          },
        });
      }),
    );
    await expect(
      antigravityProvider.complete(request(), auth("ya29.antigravity-test-token-000004")),
    ).rejects.toThrow(/without a visible answer/);
  });
});

describe("antigravity provider streaming", () => {
  it("streams wrapped SSE frames with thoughts, tool calls and usage", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        calls.push(url);
        if (url.endsWith("/v1internal:loadCodeAssist")) return jsonResponse(loadedAccount);
        return sseResponse([
          wrappedSse({
            candidates: [
              { content: { role: "model", parts: [{ text: "weighing two options", thought: true }] } },
            ],
          }),
          wrappedSse({
            candidates: [{ content: { role: "model", parts: [{ text: "final " }] } }],
          }),
          wrappedSse({
            candidates: [{ content: { role: "model", parts: [{ text: "answer" }] } }],
          }),
          wrappedSse({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    {
                      functionCall: { name: "fs_read", args: { path: "docs/example.md" }, id: "call_1" },
                      thoughtSignature: "sig_123",
                    },
                  ],
                },
              },
            ],
          }),
          wrappedSse({
            candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP" }],
            usageMetadata: {
              promptTokenCount: 1234,
              candidatesTokenCount: 56,
              totalTokenCount: 1290,
              cachedContentTokenCount: 1000,
              thoughtsTokenCount: 12,
            },
          }),
        ]);
      }),
    );

    const tokens: string[] = [];
    const events: ProviderStreamEvent[] = [];
    const toolDeltas: Array<{ index: number; id?: string; name: string; argumentsBytes: number }> = [];
    const result = await withSessionAffinity("antigravity-stream", () =>
      antigravityProvider.stream!(
        {
          ...request({ tools: [TOOL], toolChoice: "auto" }),
          onStreamEvent: (event) => events.push(event),
          onToolCallDelta: (delta) => toolDeltas.push(delta),
        },
        auth("ya29.antigravity-test-token-000005"),
        (token) => tokens.push(token),
      ),
    );

    expect(calls).toEqual([
      "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
      "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
      "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
    ]);
    expect(tokens).toEqual(["final ", "answer"]);
    expect(events.filter((event) => event.type === "reasoning_delta")).toEqual([
      { type: "reasoning_delta", text: "weighing two options" },
    ]);
    expect(toolDeltas).toEqual([
      { index: 0, id: "call_1", name: "fs.read", argumentsBytes: 26 },
    ]);
    expect(result).toMatchObject({
      text: "final answer",
      provider: "antigravity",
      model: "gemini-helium-high",
      api: "gemini-generate-content",
      finishReason: "STOP",
      toolCalls: [
        {
          id: "call_1",
          name: "fs.read",
          args: { path: "docs/example.md" },
          thoughtSignature: "sig_123",
        },
      ],
      usage: {
        promptTokens: 1234,
        completionTokens: 68,
        totalTokens: 1290,
        cachedPromptTokens: 1000,
        reasoningTokens: 12,
        exact: true,
      },
    });
    expect(result.reasoningArtifacts?.map((artifact) => artifact.kind)).toEqual([
      "plaintext",
      "thought-signature",
    ]);
  });

  it("accepts bare Gemini SSE frames", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/v1internal:loadCodeAssist")) return jsonResponse(loadedAccount);
        return sseResponse([
          `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "bare answer" }], role: "model" } }] })}\n\n`,
          `data: ${JSON.stringify({ candidates: [{ content: { parts: [] }, finishReason: "STOP" }] })}\n\n`,
        ]);
      }),
    );
    const result = await antigravityProvider.stream!(
      request(),
      auth("ya29.antigravity-test-token-000006"),
      () => {},
    );
    expect(result.text).toBe("bare answer");
    expect(result.finishReason).toBe("STOP");
  });

  it("fails a stream that ends without finishReason and marks the emitted bytes", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/v1internal:loadCodeAssist")) return jsonResponse(loadedAccount);
        return sseResponse([
          wrappedSse({ candidates: [{ content: { role: "model", parts: [{ text: "partial" }] } }] }),
        ]);
      }),
    );
    let caught: unknown;
    try {
      await antigravityProvider.stream!(
        request(),
        auth("ya29.antigravity-test-token-000007"),
        () => {},
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/stream ended without terminal proof/);
    expect(streamEmittedBytes(caught)).toBeGreaterThan(0);
  });

  it("refreshes and retries once when the token is rejected before any output", async () => {
    const oldToken = "ya29.antigravity-old-token-000008";
    const freshToken = "ya29.antigravity-fresh-token-00008";
    await appendProviderKey("antigravity", oldToken, {
      refreshToken: "refresh-token-old",
      expiresAt: Date.now() + 60 * 60 * 1000,
    });
    const calls: Array<{ url: string; auth?: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        const headers = init.headers as Record<string, string>;
        calls.push({ url, auth: headers.Authorization });
        if (url === "https://oauth2.googleapis.com/token") {
          return jsonResponse({
            access_token: freshToken,
            expires_in: 3599,
            scope: "openid https://www.googleapis.com/auth/userinfo.email",
            token_type: "Bearer",
          });
        }
        if (headers.Authorization === `Bearer ${oldToken}`) {
          return jsonResponse(
            { error: { code: 401, message: "Requested entity was not found.", status: "UNAUTHENTICATED" } },
            401,
          );
        }
        if (url.endsWith("/v1internal:loadCodeAssist")) return jsonResponse(loadedAccount);
        return sseResponse([
          wrappedSse({ candidates: [{ content: { role: "model", parts: [{ text: "renewed" }] } }] }),
          wrappedSse({ candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP" }] }),
        ]);
      }),
    );

    const statuses: string[] = [];
    const result = await antigravityProvider.stream!(
      request(),
      auth(oldToken),
      () => {},
      (status) => statuses.push(status),
    );

    expect(result.text).toBe("renewed");
    expect(statuses).toEqual([
      "ℹ Antigravity authentication rejected — refreshing token",
      "ℹ Antigravity token refreshed — retrying request",
    ]);
    expect(calls.filter((call) => call.url === "https://oauth2.googleapis.com/token")).toHaveLength(1);
    expect(calls.at(-1)).toEqual({
      url: "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
      auth: `Bearer ${freshToken}`,
    });
    const stored = await getProviderKeys("antigravity");
    expect(stored.keys[0]).toMatchObject({
      value: freshToken,
      refreshToken: "refresh-token-old",
    });
  });

  it("does not refresh or replay after output was already emitted", async () => {
    const oldToken = "ya29.antigravity-old-token-000009";
    await appendProviderKey("antigravity", oldToken, {
      refreshToken: "refresh-token-midstream",
      expiresAt: Date.now() + 60 * 60 * 1000,
    });
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        calls.push(url);
        if (url.endsWith("/v1internal:loadCodeAssist")) return jsonResponse(loadedAccount);
        return sseResponse([
          wrappedSse({ candidates: [{ content: { role: "model", parts: [{ text: "partial" }] } }] }),
          wrappedSse({
            error: { code: 401, message: "Token expired", status: "UNAUTHENTICATED" },
          }),
        ]);
      }),
    );

    const tokens: string[] = [];
    let caught: unknown;
    try {
      await antigravityProvider.stream!(request(), auth(oldToken), (token) => tokens.push(token));
    } catch (error) {
      caught = error;
    }
    expect(tokens).toEqual(["partial"]);
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("Token expired");
    expect(streamEmittedBytes(caught)).toBeGreaterThan(0);
    expect(calls).toEqual([
      "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
      "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
      "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
    ]);
  });
});

const LIVE_CARBON_CATALOG = {
  models: {
    "gemini-4-carbon-medium": {
      displayName: "Gemini 4 Carbon (Medium)",
      supportsImages: true,
      supportsThinking: true,
      thinkingLevel: 2,
      maxTokens: 1_048_576,
      maxOutputTokens: 65_536,
      model: "MODEL_PLACEHOLDER_M438",
    },
    "gemini-4-carbon-high": {
      displayName: "Gemini 4 Carbon (High)",
      supportsImages: true,
      supportsThinking: true,
      thinkingLevel: 3,
      maxTokens: 1_048_576,
      maxOutputTokens: 65_536,
      model: "MODEL_PLACEHOLDER_M439",
    },
    "gemini-4-carbon-low": {
      displayName: "Gemini 4 Carbon (Low)",
      supportsImages: true,
      supportsThinking: true,
      thinkingLevel: 1,
      maxTokens: 1_048_576,
      maxOutputTokens: 65_536,
      model: "MODEL_PLACEHOLDER_M440",
    },
  },
  defaultAgentModelId: "gemini-4-carbon-medium",
  agentModelSorts: [
    {
      groups: [
        {
          modelIds: [
            "gemini-4-carbon-medium",
            "gemini-4-carbon-high",
            "gemini-4-carbon-low",
          ],
        },
      ],
    },
  ],
  groupedModels: {},
};

function stubCarbonFetch(calls: Array<{ url: string; init: RequestInit }>): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith("/v1internal:loadCodeAssist")) return jsonResponse(loadedAccount);
      if (url.endsWith("/v1internal:fetchAvailableModels")) {
        return jsonResponse(LIVE_CARBON_CATALOG);
      }
      return jsonResponse({
        response: {
          candidates: [
            {
              content: { role: "model", parts: [{ text: "carbon answer" }] },
              finishReason: "STOP",
            },
          ],
        },
      });
    }),
  );
}

describe("antigravity live model resolution", () => {
  it("falls back to the live default model when the requested model is unavailable", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    stubCarbonFetch(calls);

    const result = await antigravityProvider.complete(
      request({ model: "gemini-helium" }),
      auth("ya29.antigravity-test-token-000010"),
    );

    const generate = calls.find((call) => call.url.endsWith("/v1internal:generateContent"));
    const body = parseBody(generate!.init) as Record<string, unknown>;
    expect(body.model).toBe("gemini-4-carbon-medium");
    expect(body.request).toMatchObject({
      labels: { model_enum: "MODEL_PLACEHOLDER_M438" },
      generationConfig: {
        thinkingConfig: { includeThoughts: true, thinkingLevel: "MEDIUM" },
      },
    });
    expect(result.model).toBe("gemini-4-carbon");
  });

  it("maps a base model plus effort to the agy variant request", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    stubCarbonFetch(calls);

    const result = await antigravityProvider.complete(
      request({ model: "gemini-4-carbon", thinking: { enabled: true, effort: "low" } }),
      auth("ya29.antigravity-test-token-000011"),
    );

    const generate = calls.find((call) => call.url.endsWith("/v1internal:generateContent"));
    const body = parseBody(generate!.init) as Record<string, unknown>;
    expect(body.model).toBe("gemini-4-carbon-low");
    expect(body.request).toMatchObject({
      labels: { model_enum: "MODEL_PLACEHOLDER_M440" },
      generationConfig: {
        thinkingConfig: { includeThoughts: true, thinkingLevel: "LOW" },
      },
    });
    expect(result.model).toBe("gemini-4-carbon");
  });
});

describe("antigravity project resolution", () => {
  const NO_PROJECT_ACCOUNT = {
    allowedTiers: [
      {
        id: "standard-tier",
        name: "Antigravity",
        userDefinedCloudaicompanionProject: true,
        isDefault: true,
      },
    ],
  };

  function stubNoProjectFetch(
    calls: Array<{ url: string; init: RequestInit }>,
    account: unknown = NO_PROJECT_ACCOUNT,
  ): void {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        if (url.endsWith("/v1internal:loadCodeAssist")) return jsonResponse(account);
        if (url.endsWith("/v1internal:fetchAvailableModels")) {
          return jsonResponse(LIVE_CARBON_CATALOG);
        }
        return jsonResponse({
          response: {
            candidates: [
              {
                content: { role: "model", parts: [{ text: "ok" }] },
                finishReason: "STOP",
              },
            ],
          },
        });
      }),
    );
  }

  it("lists models without a project when the account has none", async () => {
    vi.stubEnv("ANTIGRAVITY_PROJECT", "");
    vi.stubEnv("GOOGLE_CLOUD_PROJECT", "");
    const calls: Array<{ url: string; init: RequestInit }> = [];
    stubNoProjectFetch(calls);

    const models = await antigravityProvider.listModels(
      auth("ya29.antigravity-test-token-000012"),
    );

    expect(models).toEqual(["gemini-4-carbon"]);
    const fetchCall = calls.find((call) =>
      call.url.endsWith("/v1internal:fetchAvailableModels"),
    );
    expect(parseBody(fetchCall!.init)).toEqual({});
  });

  it("reports a clear error when the account has no Antigravity project", async () => {
    vi.stubEnv("ANTIGRAVITY_PROJECT", "");
    vi.stubEnv("GOOGLE_CLOUD_PROJECT", "");
    const calls: Array<{ url: string; init: RequestInit }> = [];
    stubNoProjectFetch(calls);

    await expect(
      antigravityProvider.complete(
        request({ model: "gemini-4-carbon" }),
        auth("ya29.antigravity-test-token-000013"),
      ),
    ).rejects.toThrow(/no Antigravity project/);
  });

  it("uses ANTIGRAVITY_PROJECT when the account has no project", async () => {
    vi.stubEnv("ANTIGRAVITY_PROJECT", "user-project");
    const calls: Array<{ url: string; init: RequestInit }> = [];
    stubNoProjectFetch(calls);

    const result = await antigravityProvider.complete(
      request({ model: "gemini-4-carbon" }),
      auth("ya29.antigravity-test-token-000014"),
    );

    expect(result.text).toBe("ok");
    const generate = calls.find((call) =>
      call.url.endsWith("/v1internal:generateContent"),
    );
    expect((parseBody(generate!.init) as Record<string, unknown>).project).toBe(
      "user-project",
    );
  });
});

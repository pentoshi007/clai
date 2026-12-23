import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withSessionAffinity } from "../src/llm/session-affinity.js";
import { ProviderError } from "../src/llm/http.js";
import {
  createReasoningArtifact,
  createReasoningArtifactProvenance,
} from "../src/llm/reasoning-artifacts.js";
import {
  ANTIGRAVITY_GZIP_MIN_BYTES,
  antigravityErrorFromPayload,
  antigravityRequestBody,
  antigravityRpc,
  assertAntigravityFinishReasonAllowed,
  encodeAntigravityRequestBody,
  nextAntigravityRequestIdentity,
  resetAntigravityRequestIdentities,
  unwrapAntigravityResponse,
  type AntigravityRequestIdentity,
} from "../src/llm/antigravity/antigravity-wire.js";
import {
  ANTIGRAVITY_API_BASE_URL,
  ANTIGRAVITY_OAUTH_MANUAL_REDIRECT_URI,
  antigravityApiHeaders,
  antigravityArch,
  antigravityOsType,
  antigravityUserAgent,
  buildAntigravityLoginUrl,
} from "../src/llm/antigravity/antigravity-oauth.js";
import type { CompletionRequest, ToolDefinition } from "../src/types.js";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";

const TOOL: ToolDefinition = {
  name: "fs.read",
  wireName: "fs_read",
  description: "read a file",
  parameters: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  },
};

const IDENTITY: AntigravityRequestIdentity = {
  cascadeId: "cascade-uuid",
  trajectoryId: "trajectory-uuid",
  sessionId: "-9182709921016285770",
  sequence: 0,
};

function request(overrides: Partial<CompletionRequest> = {}): CompletionRequest {
  return {
    provider: "antigravity",
    model: "gemini-helium-high",
    messages: [
      { role: "system", content: "stable system prefix" },
      { role: "user", content: "hello" },
    ],
    ...overrides,
  };
}

function bodyFor(
  overrides: Partial<CompletionRequest> = {},
  model = "gemini-helium-high",
  identity = IDENTITY,
): Record<string, unknown> {
  return antigravityRequestBody(request({ model, ...overrides }), {
    stream: true,
    project: "aicode-consumers",
    model,
    identity,
  });
}

afterEach(() => {
  resetAntigravityRequestIdentities();
  vi.unstubAllGlobals();
});

describe("antigravity request construction", () => {
  it("wraps requests in the agy v1internal envelope", () => {
    const before = Date.now();
    const body = bodyFor();
    const after = Date.now();
    expect(Object.keys(body).sort()).toEqual([
      "model",
      "project",
      "request",
      "requestId",
      "requestType",
      "userAgent",
    ]);
    expect(body.project).toBe("aicode-consumers");
    expect(body.model).toBe("gemini-helium-high");
    expect(body.userAgent).toBe("antigravity");
    expect(body.requestType).toBe("agent");
    const match = /^agent\/cascade-uuid\/(\d+)\/trajectory-uuid\/1$/.exec(String(body.requestId));
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBeGreaterThanOrEqual(before);
    expect(Number(match![1])).toBeLessThanOrEqual(after);

    expect(body.request).toMatchObject({
      sessionId: "-9182709921016285770",
      labels: {
        cascade_id: "cascade-uuid",
        last_step_index: "0",
        model_enum: "MODEL_PLACEHOLDER_M556",
        request_id: "trajectory-uuid-0",
        root_cascade_id: "cascade-uuid",
        trajectory_id: "trajectory-uuid",
        trajectory_source: "CORTEX_TRAJECTORY_SOURCE_CLI",
        used_claude: "false",
        used_claude_conservative: "false",
        used_non_gemini_model: "false",
      },
      generationConfig: {
        maxOutputTokens: 262_144,
        thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" },
      },
      systemInstruction: { role: "user", parts: [{ text: "stable system prefix" }] },
      contents: [{ role: "user", parts: [{ text: "hello" }] }],
    });
  });

  it("advances the step index and trajectory sequence per session request", () => {
    resetAntigravityRequestIdentities();
    const [first, second] = withSessionAffinity("antigravity-session", () => [
      nextAntigravityRequestIdentity(),
      nextAntigravityRequestIdentity(),
    ]);
    expect(second.cascadeId).toBe(first.cascadeId);
    expect(second.trajectoryId).toBe(first.trajectoryId);
    expect(second.sessionId).toBe(first.sessionId);
    expect([first.sequence, second.sequence]).toEqual([0, 1]);

    const body = bodyFor({}, "gemini-helium-high", second);
    expect(String(body.requestId)).toMatch(/\/3$/);
    expect((body.request as Record<string, unknown>).labels).toMatchObject({
      last_step_index: "2",
      request_id: `${second.trajectoryId}-1`,
    });

    resetAntigravityRequestIdentities();
    const repeated = withSessionAffinity("antigravity-session", () =>
      nextAntigravityRequestIdentity(),
    );
    expect(repeated).toMatchObject({
      cascadeId: first.cascadeId,
      trajectoryId: first.trajectoryId,
      sessionId: first.sessionId,
      sequence: 0,
    });
  });

  it("derives the thinking level from the model and lets /effort override it", () => {
    const low = bodyFor({}, "gemini-helium-low");
    expect(
      (low.request as { generationConfig: { thinkingConfig: { thinkingLevel: string } } })
        .generationConfig.thinkingConfig.thinkingLevel,
    ).toBe("LOW");
    const overridden = bodyFor(
      {
        thinking: { enabled: true, effort: "xhigh" },
        maxTokens: 512,
        temperature: 0.2,
      },
      "gemini-helium-low",
    );
    expect(
      (overridden.request as { generationConfig: Record<string, unknown> }).generationConfig,
    ).toEqual({
      temperature: 0.2,
      maxOutputTokens: 512,
      thinkingConfig: { includeThoughts: true, thinkingLevel: 100 },
    });
  });

  it("maps a base model and effort to the agy variant model, enum and thinking level", () => {
    const fallback = bodyFor({}, "gemini-helium");
    expect(fallback.model).toBe("gemini-helium-high");
    expect((fallback.request as Record<string, unknown>).labels).toMatchObject({
      model_enum: "MODEL_PLACEHOLDER_M556",
    });
    expect(
      (fallback.request as { generationConfig: { thinkingConfig: { thinkingLevel: string } } })
        .generationConfig.thinkingConfig.thinkingLevel,
    ).toBe("HIGH");

    const low = bodyFor({ thinking: { enabled: true, effort: "low" } }, "gemini-helium");
    expect(low.model).toBe("gemini-helium-low");
    expect((low.request as Record<string, unknown>).labels).toMatchObject({
      model_enum: "MODEL_PLACEHOLDER_M558",
    });
    expect(
      (low.request as { generationConfig: { thinkingConfig: { thinkingLevel: string } } })
        .generationConfig.thinkingConfig.thinkingLevel,
    ).toBe("LOW");

    const xhigh = bodyFor({ thinking: { enabled: true, effort: "xhigh" } }, "gemini-helium");
    expect(xhigh.model).toBe("gemini-helium-xhigh");
    expect((xhigh.request as Record<string, unknown>).labels).toMatchObject({
      model_enum: "MODEL_PLACEHOLDER_M559",
    });
    expect(
      (xhigh.request as { generationConfig: { thinkingConfig: { thinkingLevel: number } } })
        .generationConfig.thinkingConfig.thinkingLevel,
    ).toBe(100);
  });

  it("sends native Gemini function declarations and omits auto toolConfig", () => {
    const body = bodyFor({ tools: [TOOL], toolChoice: "auto" });
    const inner = body.request as Record<string, unknown>;
    expect(inner.tools).toEqual([
      {
        functionDeclarations: [
          {
            name: "fs_read",
            description: "read a file",
            parameters: {
              type: "object",
              properties: { path: { type: "string" } },
              required: ["path"],
            },
          },
        ],
      },
    ]);
    expect(inner).not.toHaveProperty("toolConfig");

    const required = bodyFor({ tools: [TOOL], toolChoice: "required" });
    expect((required.request as Record<string, unknown>).toolConfig).toEqual({
      functionCallingConfig: { mode: "ANY" },
    });
  });

  it("replays signed and unsigned tool calls like agy", () => {
    const messages: CompletionRequest["messages"] = [
      { role: "user", content: "read the example file" },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "call_1",
            name: "fs.read",
            args: { path: "docs/example.md" },
            rawArguments: '{"path":"docs/example.md"}',
            thoughtSignature: "sig_abc",
          },
        ],
      },
      {
        role: "tool",
        content: "example file contents",
        toolCallId: "call_1",
        name: "fs.read",
        ok: true,
      },
    ];
    const signed = bodyFor({
      messages: messages.map((message) =>
        message.role === "assistant"
          ? {
              ...message,
              reasoningArtifacts: [
                createReasoningArtifact({
                  kind: "thought-signature",
                  raw: "sig_abc",
                  provenance: createReasoningArtifactProvenance({
                    provider: "antigravity",
                    model: "gemini-helium-high",
                    dialect: "gemini-generate-content",
                    endpoint: ANTIGRAVITY_API_BASE_URL,
                  }),
                  replay: { scope: "tool-turn", persistence: "tool-turn" },
                  position: { sequence: 0, placement: "on-tool-call", toolCallIndex: 0 },
                }),
              ],
            }
          : message,
      ),
      tools: [TOOL],
      toolChoice: "auto",
    });
    expect((signed.request as { contents: unknown[] }).contents).toEqual([
      { role: "user", parts: [{ text: "read the example file" }] },
      {
        role: "model",
        parts: [
          {
            functionCall: {
              id: "call_1",
              name: "fs_read",
              args: { path: "docs/example.md" },
            },
            thoughtSignature: "sig_abc",
          },
        ],
      },
      {
        role: "model",
        parts: [
          {
            functionResponse: {
              id: "call_1",
              name: "fs_read",
              response: { result: "example file contents" },
            },
          },
        ],
      },
    ]);

    const unsigned = bodyFor({
      messages: messages.map((message) =>
        message.role === "assistant"
          ? {
              ...message,
              toolCalls: message.toolCalls!.map(({ thoughtSignature: _sig, ...call }) => call),
            }
          : message,
      ),
      tools: [TOOL],
      toolChoice: "auto",
    });
    const unsignedContents = (
      unsigned.request as { contents: Array<{ parts: Array<Record<string, unknown>> }> }
    ).contents;
    expect(unsignedContents[1]!.parts[0]!.thoughtSignature).toBe(
      "skip_thought_signature_validator",
    );
  });

  it("sends inline images", () => {
    const body = bodyFor({
      messages: [
        {
          role: "user",
          content: "describe this image",
          images: [{ mediaType: "image/png", dataBase64: TINY_PNG_BASE64, path: "tiny.png" }],
        },
      ],
    });
    const contents = (body.request as { contents: Array<{ parts: unknown[] }> }).contents;
    expect(contents[0]!.parts).toEqual([
      { text: "describe this image" },
      { inlineData: { mimeType: "image/png", data: TINY_PNG_BASE64 } },
    ]);
  });
});

describe("antigravity transport", () => {
  it("gzip-compresses bodies at the agy threshold", () => {
    expect(ANTIGRAVITY_GZIP_MIN_BYTES).toBe(1024);
    const small = "a".repeat(1023);
    const smallEncoded = encodeAntigravityRequestBody(small);
    expect(smallEncoded.body).toBe(small);
    expect(smallEncoded.headers).toEqual({});

    const large = JSON.stringify({ text: "b".repeat(1024) });
    const largeEncoded = encodeAntigravityRequestBody(large);
    expect(largeEncoded.headers).toEqual({ "Content-Encoding": "gzip" });
    expect(largeEncoded.body).toBeInstanceOf(Uint8Array);
    expect(gunzipSync(largeEncoded.body as Uint8Array).toString("utf8")).toBe(large);
  });

  it("builds the agy user agent and headers", () => {
    expect(antigravityOsType("win32")).toBe("windows");
    expect(antigravityOsType("darwin")).toBe("darwin");
    expect(antigravityArch("x64")).toBe("amd64");
    expect(antigravityArch("ia32")).toBe("386");
    expect(antigravityUserAgent("consumer")).toBe(
      `antigravity/cli/1.6.2 (aidev_client; os_type=${antigravityOsType()}; arch=${antigravityArch()}; cl=1050352594; auth_method=consumer)`,
    );
    expect(antigravityApiHeaders("token-123")).toEqual({
      "User-Agent": antigravityUserAgent("consumer"),
      "Content-Type": "application/json",
      Authorization: "Bearer token-123",
      "X-Aicode-Account-Track": "consumer",
    });
  });

  it("posts to v1internal RPCs with agy headers and gzip body", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const payload = { project: "aicode-consumers", padding: "x".repeat(2048) };
    await withSessionAffinity("sess", () =>
      antigravityRpc("tok_abc", "loadCodeAssist", payload, {
        authMethod: "consumer",
        generation: true,
      }),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${ANTIGRAVITY_API_BASE_URL}/v1internal:loadCodeAssist`);
    expect(calls[0]!.init.method).toBe("POST");
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers).toEqual({
      "User-Agent": antigravityUserAgent("consumer"),
      "Content-Type": "application/json",
      Authorization: "Bearer tok_abc",
      "X-Aicode-Account-Track": "consumer",
      "Content-Encoding": "gzip",
    });
    expect(headers["x-session-affinity"]).toBeUndefined();
    expect(headers["x-clai-session"]).toBeUndefined();
    expect(
      JSON.parse(gunzipSync(calls[0]!.init.body as Uint8Array).toString("utf8")),
    ).toEqual(payload);
  });

  it("builds the captured agy OAuth login URL", () => {
    const url = buildAntigravityLoginUrl({
      redirectUri: ANTIGRAVITY_OAUTH_MANUAL_REDIRECT_URI,
      state: "state-123",
      codeChallenge: "challenge-456",
    });
    expect(url).toBe(
      "https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com&code_challenge=challenge-456&code_challenge_method=S256&prompt=consent&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fflexible-api&state=state-123",
    );
  });
});

describe("antigravity response parsing", () => {
  it("unwraps the response envelope and tolerates bare payloads", () => {
    const inner = { candidates: [{ content: { parts: [{ text: "hi" }] } }] };
    expect(unwrapAntigravityResponse({ response: inner, traceId: "t", metadata: {} })).toEqual(inner);
    expect(unwrapAntigravityResponse(inner)).toEqual(inner);
    expect(unwrapAntigravityResponse(null)).toEqual({});
  });

  it("extracts Antigravity error payloads as ProviderError", () => {
    const error = antigravityErrorFromPayload({
      error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" },
    });
    expect(error).toBeInstanceOf(ProviderError);
    expect(error?.status).toBe(404);
    expect(error?.message).toContain("Requested entity was not found.");
    expect(error?.message).toContain("NOT_FOUND");

    const wrapped = antigravityErrorFromPayload({
      response: {
        error: { code: 429, message: "Too many requests", status: "RESOURCE_EXHAUSTED" },
      },
    });
    expect(wrapped?.status).toBe(429);
    expect(wrapped?.message).toContain("Too many requests");

    const stringError = antigravityErrorFromPayload({ error: "invalid token" });
    expect(stringError?.message).toContain("invalid token");
    expect(antigravityErrorFromPayload({ response: { candidates: [] } })).toBeUndefined();
  });

  it("rejects only blocking finish reasons", () => {
    expect(() => assertAntigravityFinishReasonAllowed("STOP")).not.toThrow();
    expect(() => assertAntigravityFinishReasonAllowed(undefined)).not.toThrow();
    expect(() => assertAntigravityFinishReasonAllowed("SAFETY")).toThrow(/blocked/);
    expect(() => assertAntigravityFinishReasonAllowed("recitation")).toThrow(/blocked/);
  });
});

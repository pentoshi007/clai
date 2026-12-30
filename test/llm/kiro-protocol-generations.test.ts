import { afterEach, describe, expect, it, vi } from "vitest";

import {
  kiroModelCatalog,
  kiroProvider,
  resetKiroModelCacheForTesting,
} from "../../src/llm/kiro.js";
import {
  encodeKiroFrame,
  installKiroFetch,
  isKiroCatalogRequest,
  isKiroCreateResponseRequest,
  isKiroFeatureConfigRequest,
  kiroCatalogResponse,
  kiroFeatureConfigResponse,
  kiroSseResponse,
  kiroStreamResponse,
  requestBody,
} from "../helpers/kiro-fixtures.js";

const KEY = "kiro-protocol-test-key";
const RESPONSE = kiroSseResponse([
  { type: "response.output_text.delta", delta: "ok" },
  { type: "response.completed", response: { status: "completed" } },
]);
const LEGACY_RESPONSE = kiroStreamResponse([
  encodeKiroFrame({ ":event-type": "assistantResponseEvent" }, { content: "ok" }),
]);

const claudeSchema = {
  type: "object",
  properties: {
    thinking: {
      type: "object",
      properties: { type: { type: "string", enum: ["adaptive"] } },
    },
    output_config: {
      type: "object",
      properties: {
        effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max"],
        },
      },
    },
    max_tokens: { type: "integer", minimum: 1, maximum: 64_000 },
  },
};

const gptSchema = {
  type: "object",
  properties: {
    reasoning: {
      type: "object",
      properties: {
        effort: {
          type: "string",
          enum: ["none", "minimal", "low", "medium", "high"],
        },
      },
    },
  },
};

function catalogModels() {
  return [
    {
      modelId: "claude-opus-5",
      tokenLimits: { maxInputTokens: 1_000_000, maxOutputTokens: 64_000 },
      supportedInputTypes: ["TEXT", "IMAGE"],
      promptCaching: {
        supportsPromptCaching: true,
        maximumCacheCheckpointsPerRequest: 4,
        minimumTokensPerCacheCheckpoint: 1_024,
      },
      additionalModelRequestFieldsSchema: claudeSchema,
    },
    {
      modelId: "gpt-6",
      tokenLimits: { maxInputTokens: 400_000, maxOutputTokens: 32_000 },
      supportedInputTypes: ["TEXT"],
      additionalModelRequestFieldsSchema: gptSchema,
    },
  ];
}

function generationCalls(
  calls: readonly [unknown, RequestInit | undefined][],
): [unknown, RequestInit | undefined][] {
  return calls.filter(([input, init]) => !isKiroCatalogRequest(input, init));
}

function installCreateResponseFetch(
  handler: (input: unknown, init?: RequestInit) => Promise<Response>,
) {
  return installKiroFetch(async (input, init) =>
    isKiroFeatureConfigRequest(init)
      ? kiroFeatureConfigResponse(true)
      : handler(input, init));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetKiroModelCacheForTesting();
});

describe("Kiro catalog generations and reasoning wire fields", () => {
  it("uses modern management discovery and CreateResponse routing with schema metadata", async () => {
    const calls: Array<[unknown, RequestInit | undefined]> = [];
    installCreateResponseFetch(async (input, init) => {
      calls.push([input, init]);
      if (isKiroCatalogRequest(input, init)) {
        return kiroCatalogResponse(catalogModels());
      }
      return RESPONSE.clone();
    });

    const models = await kiroProvider.listModels!({ apiKey: KEY });
    expect(models).toContain("claude-opus-5-thinking");
    expect(models).toContain("gpt-6-thinking");

    await kiroProvider.complete(
      {
        model: "claude-opus-5",
        messages: [{ role: "user", content: "solve" }],
        maxTokens: 80_000,
        thinking: { enabled: true, effort: "max" },
      },
      { apiKey: KEY },
    );
    await kiroProvider.complete(
      {
        model: "claude-opus-5",
        messages: [{ role: "user", content: "brief" }],
        thinking: { enabled: false, effort: "none" },
      },
      { apiKey: KEY },
    );
    await kiroProvider.complete(
      {
        model: "gpt-6",
        messages: [{ role: "user", content: "disabled" }],
        thinking: { enabled: false, effort: "none" },
      },
      { apiKey: KEY },
    );
    await kiroProvider.complete(
      {
        model: "gpt-6",
        messages: [{ role: "user", content: "deep" }],
        thinking: { enabled: true, effort: "xhigh" },
      },
      { apiKey: KEY },
    );
    await kiroProvider.complete(
      {
        model: "claude-opus-5-thinking",
        messages: [{ role: "user", content: "explicitly disabled" }],
        thinking: { enabled: false, effort: "high" },
      },
      { apiKey: KEY },
    );

    const catalogCall = calls.find(([input, init]) =>
      isKiroCatalogRequest(input, init),
    );
    expect(String(catalogCall?.[0])).toBe("https://management.us-east-1.kiro.dev/");
    expect(catalogCall?.[1]?.method).toBe("POST");
    const catalogHeaders = new Headers(catalogCall?.[1]?.headers);
    expect(catalogHeaders.get("content-type")).toBe("application/x-amz-json-1.0");
    expect(catalogHeaders.get("x-amz-target")).toBe(
      "KiroControlPlaneBearerService.ListAvailableModels",
    );
    expect(requestBody(catalogCall?.[1])).toEqual({ origin: "KIRO_CLI" });
    expect(catalogHeaders.get("user-agent")).toContain(
      " api/kirocontrolplanebearer#1.0.0 m/N,E KiroCLI/3.14.0 KAS/0.66.182 ",
    );
    expect(catalogHeaders.get("amz-sdk-request")).toBe("attempt=1; max=3");
    expect(catalogHeaders.get("x-amzn-kiro-origin")).toBeNull();

    const generations = generationCalls(calls);
    expect(generations).toHaveLength(5);
    for (const [input, init] of generations) {
      expect(String(input)).toBe("https://runtime.us-east-1.kiro.dev/v1/responses");
      const headers = new Headers(init?.headers);
      expect(headers.get("content-type")).toBe("application/json");
      expect(headers.get("x-amz-target")).toBeNull();
      expect(headers.get("x-amzn-kiro-origin")).toBe("KIRO_CLI");
      expect(headers.get("user-agent")).toMatch(/^KiroCLI\/3\.14\.0 KAS\/0\.66\.182 /);
    }

    const bodies = generations.map(([, init]) => requestBody(init));
    expect(bodies[0]?.model).toBe("claude-opus-5");
    expect(bodies[0]?.stream).toBe(true);
    expect(bodies[0]?.origin).toBe("KIRO_CLI");
    expect(bodies[0]?.input).toEqual([{ role: "user", content: "solve" }]);
    expect(bodies[0]?.reasoning).toEqual({ effort: "max" });
    expect(bodies[1]?.reasoning).toEqual({ effort: "low" });
    expect(bodies[2]?.reasoning).toEqual({ effort: "none" });
    expect(bodies[3]?.reasoning).toEqual({ effort: "high" });
    expect(bodies[4]?.reasoning).toEqual({ effort: "low" });
    expect(kiroModelCatalog()[0]?.promptCaching).toEqual({
      supportsPromptCaching: true,
      maximumCacheCheckpointsPerRequest: 4,
      minimumTokensPerCacheCheckpoint: 1_024,
    });
  });

  it("falls back to the legacy endpoint when /v1/responses is unavailable", async () => {
    const calls: Array<[unknown, RequestInit | undefined]> = [];
    installCreateResponseFetch(async (input, init) => {
      calls.push([input, init]);
      const url = String(input);
      if (url.startsWith("https://management.")) {
        return new Response("not found", { status: 404 });
      }
      if (url.includes("ListAvailableModels")) {
        return kiroCatalogResponse([{ modelId: "claude-sonnet-4.5" }]);
      }
      if (isKiroCreateResponseRequest(input)) {
        return new Response("not found", { status: 404 });
      }
      return LEGACY_RESPONSE.clone();
    });

    const result = await kiroProvider.complete(
      {
        model: "claude-sonnet-4.5",
        messages: [{ role: "user", content: "legacy" }],
      },
      { apiKey: KEY },
    );

    expect(result.text).toBe("ok");
    expect(result.api).toBe("generate-assistant-response");
    expect(String(calls[0]?.[0])).toBe("https://management.us-east-1.kiro.dev/");
    expect(String(calls[1]?.[0])).toContain(
      "https://q.us-east-1.amazonaws.com/ListAvailableModels?",
    );
    expect(calls[1]?.[1]?.method).toBe("GET");
    expect(String(calls[2]?.[0])).toBe(
      "https://runtime.us-east-1.kiro.dev/v1/responses",
    );
    expect(String(calls[3]?.[0])).toBe(
      "https://q.us-east-1.amazonaws.com/generateAssistantResponse",
    );
    expect(new Headers(calls[3]?.[1]?.headers).get("x-amz-target")).toBeNull();
    expect(new Headers(calls[3]?.[1]?.headers).get("accept-encoding")).toBe("identity");
  });

  it("remembers a missing CreateResponse operation instead of re-probing", async () => {
    const calls: Array<[unknown, RequestInit | undefined]> = [];
    installCreateResponseFetch(async (input, init) => {
      calls.push([input, init]);
      if (isKiroCatalogRequest(input, init)) return kiroCatalogResponse([]);
      if (isKiroCreateResponseRequest(input)) {
        return new Response("not found", { status: 404 });
      }
      return LEGACY_RESPONSE.clone();
    });

    const request = {
      model: "claude-sonnet-4.5",
      messages: [{ role: "user" as const, content: "cached" }],
    };
    await kiroProvider.complete(request, { apiKey: KEY });
    await kiroProvider.complete(request, { apiKey: KEY });

    expect(
      calls.filter(([input]) => isKiroCreateResponseRequest(input)),
    ).toHaveLength(1);
  });

  it("caches a successful empty modern catalog and its runtime generation", async () => {
    const calls: Array<[unknown, RequestInit | undefined]> = [];
    installCreateResponseFetch(async (input, init) => {
      calls.push([input, init]);
      if (isKiroCatalogRequest(input, init)) return kiroCatalogResponse([]);
      return RESPONSE.clone();
    });

    expect(await kiroProvider.listModels!({ apiKey: KEY })).toEqual([]);
    expect(await kiroProvider.listModels!({ apiKey: KEY })).toEqual([]);
    await kiroProvider.complete(
      {
        model: "claude-sonnet-4.5",
        messages: [{ role: "user", content: "cached" }],
      },
      { apiKey: KEY },
    );

    expect(
      calls.filter(([input, init]) => isKiroCatalogRequest(input, init)),
    ).toHaveLength(1);
    const generationCall = calls.find(([input, init]) =>
      !isKiroCatalogRequest(input, init),
    );
    expect(String(generationCall?.[0])).toBe(
      "https://runtime.us-east-1.kiro.dev/v1/responses",
    );
  });

  it("extracts effort levels from pattern-constrained schemas", async () => {
    const calls: Array<[unknown, RequestInit | undefined]> = [];
    installCreateResponseFetch(async (input, init) => {
      calls.push([input, init]);
      if (isKiroCatalogRequest(input, init)) {
        return kiroCatalogResponse([{
          modelId: "gpt-6",
          additionalModelRequestFieldsSchema: {
            type: "object",
            properties: {
              reasoning: {
                type: "object",
                properties: {
                  effort: {
                    type: "string",
                    pattern: "^(?:low|medium|high)$",
                  },
                },
              },
            },
          },
        }]);
      }
      return RESPONSE.clone();
    });

    await kiroProvider.complete(
      {
        model: "gpt-6",
        messages: [{ role: "user", content: "think" }],
        thinking: { enabled: true, effort: "xhigh" },
      },
      { apiKey: KEY },
    );

    const generation = generationCalls(calls)[0];
    expect(requestBody(generation?.[1]).reasoning).toEqual({ effort: "high" });
  });

  it("paginates ListAvailableModels responses and stops on repeated tokens", async () => {
    const catalogTokens: Array<string | undefined> = [];
    installKiroFetch(async (input, init) => {
      if (isKiroCatalogRequest(input, init)) {
        const body = requestBody(init);
        const token = typeof body.nextToken === "string" ? body.nextToken : undefined;
        catalogTokens.push(token);
        if (!token) {
          return new Response(
            JSON.stringify({ models: [{ modelId: "claude-sonnet-4.5" }], nextToken: "page-2" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ models: [{ modelId: "gpt-6" }], nextToken: "page-2" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return RESPONSE.clone();
    });

    const models = await kiroProvider.listModels!({ apiKey: KEY });
    expect(catalogTokens).toEqual([undefined, "page-2"]);
    expect(models).toContain("claude-sonnet-4.5");
    expect(models).toContain("gpt-6");
  });

  it("rejects effort patterns with trailing suffixes", async () => {
    const calls: Array<[unknown, RequestInit | undefined]> = [];
    installCreateResponseFetch(async (input, init) => {
      calls.push([input, init]);
      if (isKiroCatalogRequest(input, init)) {
        return kiroCatalogResponse([{
          modelId: "gpt-6",
          additionalModelRequestFieldsSchema: {
            type: "object",
            properties: {
              reasoning: {
                type: "object",
                properties: {
                  effort: {
                    type: "string",
                    pattern: "^(low|high)$(?!high)",
                  },
                },
              },
            },
          },
        }]);
      }
      return RESPONSE.clone();
    });

    await kiroProvider.complete(
      {
        model: "gpt-6",
        messages: [{ role: "user", content: "think" }],
        thinking: { enabled: true, effort: "high" },
      },
      { apiKey: KEY },
    );

    const generation = generationCalls(calls)[0];
    expect(requestBody(generation?.[1]).reasoning).toBeUndefined();
  });

  it("preserves a complete cached catalog when a refresh stops partway and retries partial-only caches", async () => {
    let phase = 0;
    let catalogRequests = 0;
    installKiroFetch(async (input, init) => {
      if (isKiroCatalogRequest(input, init)) {
        catalogRequests += 1;
        const body = requestBody(init);
        const token = typeof body.nextToken === "string" ? body.nextToken : undefined;
        if (phase === 0) {
          if (!token) {
            return new Response(
              JSON.stringify({ models: [{ modelId: "claude-sonnet-4.5" }], nextToken: "page-2" }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response("upstream error", { status: 500 });
        }
        if (phase === 1) {
          if (!token) {
            return new Response(
              JSON.stringify({ models: [{ modelId: "claude-sonnet-4.5" }], nextToken: "page-2" }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({ models: [{ modelId: "gpt-6" }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (!token) {
          return new Response(
            JSON.stringify({ models: [{ modelId: "claude-sonnet-4.5" }], nextToken: "page-2" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("upstream error", { status: 500 });
      }
      return RESPONSE.clone();
    });

    const partial = await kiroProvider.listModels!({ apiKey: KEY });
    expect(partial).toContain("claude-sonnet-4.5");
    expect(catalogRequests).toBe(2);

    phase = 1;
    const complete = await kiroProvider.listModels!({ apiKey: KEY });
    expect(complete).toContain("claude-sonnet-4.5");
    expect(complete).toContain("gpt-6");
    const countAfterComplete = catalogRequests;

    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(31 * 60 * 1000);
      phase = 2;
      const retained = await kiroProvider.listModels!({ apiKey: KEY });
      expect(retained).toContain("claude-sonnet-4.5");
      expect(retained).toContain("gpt-6");
      expect(catalogRequests).toBeGreaterThan(countAfterComplete);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops catalog discovery immediately when request signal aborts", async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    installCreateResponseFetch(async (input, init) => {
      calls.push(String(input));
      if (isKiroCatalogRequest(input, init)) {
        controller.abort(new DOMException("cancelled", "AbortError"));
        return new Response(
          JSON.stringify({ models: [{ modelId: "claude-sonnet-4.5" }], nextToken: "page-2" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return RESPONSE.clone();
    });

    await expect(
      kiroProvider.complete(
        {
          model: "claude-sonnet-4.5",
          messages: [{ role: "user", content: "hi" }],
          signal: controller.signal,
        },
        { apiKey: KEY },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toHaveLength(1);
  });

  it("emits thinking.type without summary or max_tokens only for toggleable adaptive models", async () => {
    const calls: Array<[unknown, RequestInit | undefined]> = [];
    installCreateResponseFetch(async (input, init) => {
      calls.push([input, init]);
      if (isKiroCatalogRequest(input, init)) {
        return kiroCatalogResponse([{
          modelId: "claude-opus-5.5",
          tokenLimits: { maxInputTokens: 1_000_000, maxOutputTokens: 64_000 },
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
                  effort: { type: "string", enum: ["low", "medium", "high", "xhigh", "max"] },
                },
              },
              max_tokens: { type: "integer", minimum: 1, maximum: 64_000 },
            },
          },
        }]);
      }
      return RESPONSE.clone();
    });

    await kiroProvider.complete(
      {
        model: "claude-opus-5.5",
        messages: [{ role: "user", content: "deep" }],
        maxTokens: 32_000,
        thinking: { enabled: true, effort: "xhigh" },
      },
      { apiKey: KEY },
    );
    await kiroProvider.complete(
      {
        model: "claude-opus-5.5",
        messages: [{ role: "user", content: "fast" }],
        thinking: { enabled: false, effort: "xhigh" },
      },
      { apiKey: KEY },
    );

    const bodies = generationCalls(calls).map(([, init]) => requestBody(init));
    expect(bodies[0]?.reasoning).toEqual({ type: "adaptive", effort: "xhigh" });
    expect(bodies[1]?.reasoning).toEqual({ type: "disabled", effort: "low" });
  });

  it("parses defaultModel, schema hints, and refusalFallbackModels and sends Kiro CLI auth headers", async () => {
    const auth = await import("../../src/llm/kiro-auth.js");
    const socialDevice = await import("../../src/llm/kiro-social-device.js");
    const seen: Array<{ url: string; headers: Headers }> = [];
    installKiroFetch(async (input, init) => {
      const url = String(input);
      seen.push({ url, headers: new Headers(init?.headers) });
      if (url.includes("management.") && init?.headers && new Headers(init.headers).get("x-amz-target")?.includes("ListAvailableModels")) {
        return new Response(
          JSON.stringify({
            defaultModel: { modelId: "claude-opus-5.5" },
            models: [{
              modelId: "claude-opus-5.5",
              refusalFallbackModels: [{ modelId: "claude-sonnet-4.5" }],
              additionalModelRequestFieldsSchema: {
                type: "object",
                properties: {
                  thinking: {
                    type: "object",
                    properties: { type: { type: "string", enum: ["adaptive", "disabled"], default: "adaptive" } },
                  },
                  output_config: {
                    type: "object",
                    properties: { effort: { type: "string", enum: ["low", "medium", "high"], default: "high" } },
                  },
                },
              },
            }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("client/register")) {
        return new Response(JSON.stringify({ clientId: "cid", clientSecret: "csec" }), { status: 200 });
      }
      if (url.includes("oauth/device/authorization")) {
        return new Response(JSON.stringify({ deviceCode: "dc", userCode: "uc", verificationUri: "https://example.invalid" }), { status: 200 });
      }
      return new Response(JSON.stringify({ profiles: [{ arn: "arn:aws:codewhisperer:us-east-1:123:profile/p" }] }), { status: 200 });
    });

    const catalog = await auth.discoverKiroModelsDetailed({ accessToken: "tok", authMethod: "builder-id", region: "us-east-1" });
    expect(catalog.defaultModel).toBe("claude-opus-5.5");
    expect(catalog.models[0]).toMatchObject({
      defaultEffortLevel: "high",
      thinkingToggleable: true,
      defaultThinkingEnabled: true,
      refusalFallbackModels: ["claude-sonnet-4.5"],
    });
    await auth.registerOidcClient("us-east-1");
    await socialDevice.startKiroSocialDeviceAuth("google");
    await auth.listAvailableProfiles("tok", "us-east-1");

    const header = (index: number, name: string) => seen[index]!.headers.get(name);
    expect(seen).toHaveLength(4);
    expect(header(0, "user-agent")).toContain(" m/N,E KiroCLI/3.14.0 KAS/0.66.182 ");
    expect(header(1, "user-agent")).toMatch(/^aws-sdk-rust\/1\.6\.0 ua\/2\.1 api\/ssooidc\//);
    expect(header(2, "user-agent")).toBe("Kiro-CLI");
    expect(header(2, "accept-encoding")).toBe("gzip");
    expect(seen[3]!.url).toBe("https://management.us-east-1.kiro.dev/");
    expect(header(3, "x-amz-target")).toBe("KiroControlPlaneBearerService.ListAvailableProfiles");
  });
});

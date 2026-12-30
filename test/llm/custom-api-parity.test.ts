import { afterEach, describe, expect, it, vi } from "vitest";
import { clearModelCatalogFacts, displayReasoningEfforts, modelVisionSupport } from "../../src/llm/capabilities.js";
import { modelMaxOutputTokens, providerAdvertisedContextWindow, resolveContextWindow } from "../../src/llm/context-windows.js";
import type { CustomProviderProfileSpec } from "../../src/llm/custom-provider-profile.js";
import { invalidateCustomProviderCache, type CustomProviderApi } from "../../src/llm/custom-providers.js";
import { listProviderModels } from "../../src/llm/model-discovery.js";
import { providerWireApi } from "../../src/llm/provider-profiles.js";
import { runWithKeyRotation } from "../../src/llm/routing/key-rotation.js";
import { getProvider } from "../../src/llm/routing/provider-selection.js";
import { withSessionAffinity } from "../../src/llm/session-affinity.js";
import { addCustomProvider, removeCustomProvider } from "../../src/store/config.js";
import type { CompletionResult, ProviderId } from "../../src/types.js";
import { ANSWER_TEXT, ANTHROPIC_THINKING_SIGNATURE, CACHED_PROMPT_TOKENS, META_ENCRYPTED_REASONING, REASONING_TEXT, TOOL_CALL_ID, TOOL_CANONICAL_NAME } from "../conformance/wire-fixtures.js";
import { captureWire, published } from "./catalog-wire-fixtures.js";
import { auth, request } from "./opencode-go-fixtures.js";

const routes = [
  ["chat-completions", "/chat/completions"],
  ["responses", "/responses"],
  ["anthropic-messages", "/messages"],
] as const;
const baseUrl = "https://custom.example/v1";
const model = published.id;
const active = new Set<string>();

function setup(api: CustomProviderApi, profile?: CustomProviderProfileSpec) {
  const id = `custom-${api}`;
  vi.stubEnv("FIXTURE_CUSTOM_KEY", profile?.authType ? undefined : auth.apiKey);
  addCustomProvider({ id, api, displayName: "Private model API", baseUrl, defaultModel: model, keyEnv: "FIXTURE_CUSTOM_KEY", profile });
  active.add(id);
  return getProvider(id as ProviderId);
}

afterEach(() => {
  for (const id of active) {
    removeCustomProvider(id);
    invalidateCustomProviderCache(id);
  }
  active.clear();
  clearModelCatalogFacts();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe.each(routes)("custom %s", (api, endpoint) => {
  it("uses the saved protocol, scoped limits, real efforts, native tools, vision and independent reasoning deltas", async () => {
    const calls = captureWire(endpoint);
    const provider = setup(api);
    const providerId = provider.id;
    expect(await listProviderModels(providerId)).toEqual([model]);
    expect(providerWireApi(providerId, model)).toBe(api);
    expect(displayReasoningEfforts(providerId, model)).toEqual(["none", "high"]);
    expect(providerAdvertisedContextWindow(providerId, model)).toBe(published.context_length);
    expect(modelVisionSupport(providerId, model)).toBe("yes");
    const answer: string[] = [];
    const reasoning: string[] = [];
    const result = await runWithKeyRotation<CompletionResult>({
      providerId, provider, model, emitKey: vi.fn(), initialAttemptReason: "initial", mode: "stream", maxRetries: 0,
      request: request(model, {
        purpose: "turn", maxTokens: 20_000, thinking: { enabled: true, effort: "low" },
        onStreamEvent: (event) => { if (event.type === "reasoning_delta") reasoning.push(event.text); },
      }),
      onToken: (token) => answer.push(token),
    });
    expect(result).toMatchObject({ provider: providerId, api, text: ANSWER_TEXT });
    expect(answer.join("")).toBe(ANSWER_TEXT);
    expect(reasoning.join("")).toContain(REASONING_TEXT);
    expect(calls).toHaveLength(1);
    const { url, headers, body } = calls[0]!;
    expect(url).toBe(baseUrl + endpoint);
    expect(body).toMatchObject({ model, stream: true, tools: [expect.anything()] });
    expect(JSON.stringify(body)).toContain("iVBORw0KGgo=");
    expect(headers[api === "anthropic-messages" ? "x-api-key" : "authorization"]).toBe(api === "anthropic-messages" ? auth.apiKey : `Bearer ${auth.apiKey}`);
    if (api === "chat-completions") {
      expect(body).toMatchObject({ reasoning_effort: "high", max_tokens: published.max_output_tokens });
    } else if (api === "responses") {
      expect(body).toMatchObject({ store: false, include: ["reasoning.encrypted_content"], reasoning: { effort: "high" }, max_output_tokens: published.max_output_tokens });
      expect(JSON.stringify(result.reasoningArtifacts)).toContain(META_ENCRYPTED_REASONING);
    } else {
      expect(body).toMatchObject({ thinking: { type: "adaptive" }, output_config: { effort: "high" }, max_tokens: published.max_output_tokens });
      expect(JSON.stringify(result.reasoningArtifacts)).toContain(ANTHROPIC_THINKING_SIGNATURE);
      const count = JSON.stringify(body).match(/"cache_control"/g)?.length ?? 0;
      expect(count).toBeGreaterThan(0);
      expect(count).toBeLessThanOrEqual(4);
    }
  });

  it("sends only declared header credentials through discovery and key rotation and parses tool calls", async () => {
    const calls = captureWire(endpoint, published, "tools");
    vi.stubEnv("CUSTOM_TENANT", "private-tenant");
    const provider = setup(api, { authType: "custom-headers", headers: { "x-tenant": "${CUSTOM_TENANT}" } });
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await listProviderModels(provider.id);
    const result = await runWithKeyRotation<CompletionResult>({
      providerId: provider.id, provider, model, emitKey: vi.fn(), initialAttemptReason: "initial", mode: "complete", maxRetries: 0, request: request(model),
    });
    expect(result.toolCalls).toMatchObject([{ id: TOOL_CALL_ID, name: TOOL_CANONICAL_NAME }]);
    expect(calls).toHaveLength(1);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    for (const [, init] of fetchSpy.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get("x-tenant")).toBe("private-tenant");
      expect(headers.has("authorization")).toBe(false);
      expect(headers.has("x-api-key")).toBe(false);
    }
    fetchSpy.mockRestore();
  });

  it("respects disabled capabilities and retains server usage without inventing controls", async () => {
    const calls = captureWire(endpoint, { ...published, supports_image_input: false, reasoning: false, supports_tools: false }, "usage");
    const provider = setup(api, { authType: "none-keyless", cache: { kind: "none-documented" } });
    await listProviderModels(provider.id);
    expect(displayReasoningEfforts(provider.id, model)).toEqual([]);
    const result = await runWithKeyRotation<CompletionResult>({
      providerId: provider.id, provider, model, emitKey: vi.fn(), initialAttemptReason: "initial", mode: "complete", maxRetries: 0, request: request(model),
    });
    expect(result.usage?.cachedPromptTokens).toBe(api === "responses" ? undefined : CACHED_PROMPT_TOKENS);
    const { body, headers } = calls[0]!;
    expect(headers).not.toHaveProperty("authorization");
    expect(headers).not.toHaveProperty("x-api-key");
    for (const field of ["tools", "tool_choice", "reasoning_effort", "reasoning", "thinking", "output_config", "prompt_cache_key"]) {
      expect(body).not.toHaveProperty(field);
    }
    expect(JSON.stringify(body)).not.toMatch(/cache_control|iVBORw0KGgo=/);
  });
});

it("isolates live model capabilities by key and endpoint, including refreshes removing metadata", async () => {
  const provider = setup("chat-completions");
  const id = provider.id;
  captureWire("/chat/completions");
  await provider.listModels!(auth);
  const other = { ...auth, baseUrl: "https://other.example/v1" };
  const anotherKey = { apiKey: "separate-key" };
  const calls = captureWire("/chat/completions", { id: model });
  await provider.listModels!(other);
  expect(displayReasoningEfforts(id, model)).toEqual([]);
  expect(modelMaxOutputTokens(id, model)).toBeUndefined();
  expect(modelVisionSupport(id, model)).toBe("unknown");
  expect(resolveContextWindow({ provider: id, model: "gpt-4o" }).source).toBe("default");
  await provider.listModels!(anotherKey);
  for (const route of [other, anotherKey, auth]) await provider.complete(request(model, { maxTokens: 20_000 }), route);
  expect(calls.map(({ body }) => body.reasoning_effort)).toEqual([undefined, undefined, "high"]);
  expect(calls.map(({ body }) => body.max_tokens)).toEqual([20_000, 20_000, published.max_output_tokens]);
});

it("honors declared limits, cache affinity and effort on manually selected Chat models", async () => {
  const provider = setup("chat-completions", {
    limits: { contextTokens: 50_000, outputTokens: 4096 },
    reasoning: { acceptedEfforts: ["medium"] },
    cache: { kind: "affinity-key", affinityField: "conversation_key" },
  });
  const calls = captureWire("/chat/completions");
  expect(displayReasoningEfforts(provider.id, model)).toEqual(["medium"]);
  expect(providerAdvertisedContextWindow(provider.id, model)).toBe(50_000);
  const send = (session: string) => withSessionAffinity(session, () => provider.complete(request(model, { maxTokens: 12_000 }), auth));
  await send("first");
  await send("first");
  await send("second");
  const keys = calls.map(({ body }) => body.conversation_key);
  expect(keys[0]).toBeTruthy();
  expect(keys[0]).toBe(keys[1]);
  expect(keys[0]).not.toBe(keys[2]);
  expect(calls[0]!.body).toMatchObject({ max_tokens: 4096, reasoning_effort: "medium" });
});

function toolTurn(api: CustomProviderApi) {
  if (api === "responses") {
    return {
      id: "resp_1", status: "completed",
      output: [
        { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque-reasoning" },
        { type: "function_call", id: "fc_1", call_id: "call_1", name: "fs_read", arguments: '{"path":"file"}' },
      ],
      usage: { input_tokens: 1100, input_tokens_details: { cached_tokens: 820, cache_write_tokens: 110 }, output_tokens: 32 },
    };
  }
  if (api === "anthropic-messages") {
    return {
      content: [
        { type: "thinking", thinking: "check the file", signature: "opaque-reasoning" },
        { type: "tool_use", id: "call_1", name: "fs_read", input: { path: "file" } },
      ],
      stop_reason: "tool_use",
      usage: { input_tokens: 170, cache_read_input_tokens: 820, cache_creation_input_tokens: 110, output_tokens: 32 },
    };
  }
  const message = {
    role: "assistant", content: "", reasoning_content: "opaque-reasoning",
    tool_calls: [{ id: "call_1", type: "function", function: { name: "fs_read", arguments: '{"path":"file"}' } }],
  };
  return {
    choices: [{ message, finish_reason: "tool_calls" }],
    usage: { prompt_tokens: 1100, prompt_tokens_details: { cached_tokens: 820, cache_write_tokens: 110 }, completion_tokens: 32 },
  };
}

it.each(routes)("retains %s tool-turn replay and cache accounting", async (api, endpoint) => {
  const provider = setup(api);
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/models")) return Response.json({ data: [published] });
    expect(url.endsWith(endpoint)).toBe(true);
    requests.push(String(init.body));
    return Response.json(toolTurn(api));
  });
  await listProviderModels(provider.id);
  const initial = request(model);
  const result = await provider.complete(initial, auth);
  expect(result.usage).toMatchObject({ cachedPromptTokens: 820, cacheCreationTokens: 110 });
  expect(result.toolCalls).toMatchObject([{ id: "call_1", name: "fs.read" }]);
  const next = request(model, {
    messages: [
      ...initial.messages,
      { role: "assistant", content: "", toolCalls: result.toolCalls, responsesReplay: result.responsesReplay, reasoningArtifacts: result.reasoningArtifacts },
      { role: "tool", toolCallId: "call_1", name: "fs.read", content: "ok" },
    ],
  });
  await provider.complete(next, auth);
  expect(requests[1]).toContain("opaque-reasoning");
  expect(requests[1]).toContain("call_1");
  if (api !== "chat-completions") {
    await provider.complete(next, { ...auth, baseUrl: "https://unrelated.example/v1" });
    expect(requests[2]).not.toContain("opaque-reasoning");
    expect(requests[2]).toContain("call_1");
  }
});

it("applies a rotated credential's own metadata and does not publish an older overlapping catalog", async () => {
  const provider = setup("chat-completions");
  const earlier = Promise.withResolvers<Response>();
  const other = { apiKey: "rotated-token" };
  const later = { apiKey: "newest-token" };
  const rotated = { ...published, max_output_tokens: 2456, reasoning_efforts: ["medium"] };
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const header = new Headers(init.headers).get("authorization");
    if (header === `Bearer ${auth.apiKey}`) return earlier.promise;
    return Response.json({ data: [header === `Bearer ${other.apiKey}` ? rotated : published] });
  });
  const pending = provider.listModels!(auth);
  await provider.listModels!(later);
  earlier.resolve(Response.json({ data: [{ id: model, supports_tools: false }] }));
  await pending;
  expect(modelMaxOutputTokens(provider.id, model)).toBe(published.max_output_tokens);
  await provider.withModelMetadata!(model, other, undefined, async () => {
    expect(modelMaxOutputTokens(provider.id, model)).toBe(rotated.max_output_tokens);
    expect(displayReasoningEfforts(provider.id, model)).toEqual(["medium"]);
  });
  expect(displayReasoningEfforts(provider.id, model)).toEqual(["none", "high"]);
});

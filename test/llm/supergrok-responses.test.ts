import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectiveContextWindowTokens } from "../../src/llm/context-windows.js";
import { displayReasoningEfforts, modelSupportsVision } from "../../src/llm/capabilities.js";
import { grokProvider } from "../../src/llm/grok.js";
import { invalidateModelLists } from "../../src/llm/model-list-cache.js";
import { defaultModels, normalizeProvider } from "../../src/llm/provider.js";
import { completeWithProvider } from "../../src/llm/router.js";
import { withSessionAffinity } from "../../src/llm/session-affinity.js";
import { resetSupergrokClientVersionForTesting } from "../../src/llm/supergrok/supergrok-transport.js";
import { supergrokProvider } from "../../src/llm/supergrok/supergrok.js";
import { getProviderKeys, unsetProviderSecret } from "../../src/store/keys.js";
import { storeSupergrokAccount } from "../../src/llm/supergrok/supergrok-accounts.js";
import type { ChatMessage, CompletionRequest, ToolDefinition } from "../../src/types.js";
import { callsTo, completedStream, fixtureCredential, fixtureKey, LIVE_MODELS, sse, stubXai } from "../helpers/supergrok-fixtures.js";

const RESPONSES = "/v1/responses";
const MODEL = "grok-9-nova";
const auth = { apiKey: fixtureKey("wire") };
const tools: ToolDefinition[] = [{ name: "lookup.city", wireName: "lookup_city", description: "Look up a city", parameters: { type: "object", properties: {} } }];
const reasoning = { type: "reasoning", id: "rs", summary: [{ type: "summary_text", text: "checking" }], encrypted_content: "opaque" };
const toolCall = { type: "function_call", id: "fc", call_id: "call_1", name: "lookup_city", arguments: '{"city":"Oslo"}', status: "completed" };
const messages: ChatMessage[] = [
  { role: "system", content: "Answer from evidence." },
  { role: "user", content: "Where is this?", images: [{ mediaType: "image/png", dataBase64: "iVBORw0KGgo=" }] },
];
const request: CompletionRequest = { model: MODEL, messages, tools, thinking: { enabled: true, effort: "high" } };
const complete = (body: CompletionRequest = request) => supergrokProvider.withModelMetadata!(MODEL, auth, undefined, () => supergrokProvider.stream!(body, auth, () => {}));

beforeEach(async () => {
  invalidateModelLists("supergrok");
  resetSupergrokClientVersionForTesting();
  await unsetProviderSecret("supergrok");
});
afterEach(() => vi.unstubAllGlobals());

describe("Grok subscription requests", () => {
  it("streams vision, reasoning and tools, then continues on a byte-identical cached prefix", async () => {
    const usage = { input_tokens: 2048, input_tokens_details: { cached_tokens: 1536 }, output_tokens: 32, output_tokens_details: { reasoning_tokens: 20 }, total_tokens: 2080 };
    const calls = stubXai({ [RESPONSES]: [sse([
      { type: "response.output_item.done", output_index: 0, item: reasoning },
      { type: "response.output_item.done", output_index: 1, item: toolCall },
      { type: "response.completed", response: { id: "resp", status: "completed", output: [reasoning, toolCall], usage } },
    ]), completedStream("Norway.")] });
    await withSessionAffinity("session-a", async () => {
      const first = await complete();
      expect(first.toolCalls).toMatchObject([{ id: "call_1", name: "lookup.city", args: { city: "Oslo" } }]);
      expect(first.usage).toMatchObject({ promptTokens: 2048, cachedPromptTokens: 1536, reasoningTokens: 20 });
      const next: ChatMessage[] = [...messages, {
        role: "assistant", content: first.text, toolCalls: first.toolCalls,
        responsesReplay: first.responsesReplay, reasoningArtifacts: first.reasoningArtifacts,
      }, { role: "tool", content: "Norway", toolCallId: "call_1" }];
      expect((await complete({ ...request, messages: next })).text).toBe("Norway.");
    });
    const sent = callsTo(calls, RESPONSES);
    const [start, followup] = sent.map(({ text }) => JSON.parse(text));
    expect(sent[0]!.url.origin).toBe("https://cli-chat-proxy.grok.com");
    expect(sent[0]!.headers.get("authorization")).toBe("Bearer access-wire-1");
    expect(sent[0]!.headers.get("x-xai-token-auth")).toBe("xai-grok-cli");
    expect(sent[0]!.headers.get("x-grok-client-version")).toMatch(/^\d+\.\d+\.\d+$/);
    expect(sent[0]!.headers.get("x-grok-conv-id")).toBe(start.prompt_cache_key);
    expect(sent[1]!.headers.get("x-grok-conv-id")).toBe(start.prompt_cache_key);
    expect(start).toMatchObject({ model: MODEL, store: false, stream: true, include: ["reasoning.encrypted_content"], reasoning: { effort: "high" } });
    expect(JSON.stringify(start.input)).toContain("data:image/png;base64,iVBORw0KGgo=");
    expect(followup.tools).toEqual(start.tools);
    expect(followup.input).toEqual([...start.input, reasoning, toolCall, { type: "function_call_output", call_id: "call_1", output: "Norway" }]);
  });

  it("separates cache routing between sessions", async () => {
    const calls = stubXai({ [RESPONSES]: () => completedStream("ok") });
    await withSessionAffinity("session-a", () => complete());
    await withSessionAffinity("session-b", () => complete());
    const keys = callsTo(calls, RESPONSES).map(({ text }) => JSON.parse(text).prompt_cache_key);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it.each([
    [429, "weekly limit reached"],
    [402, "spending-limit"],
    [403, "subscription required"],
  ])("switches to the next account on HTTP %d with an unchanged body", async (status, error) => {
    await storeSupergrokAccount(fixtureCredential("first"));
    await storeSupergrokAccount(fixtureCredential("second"));
    const calls = stubXai({ [RESPONSES]: ({ headers }) => headers.get("authorization") === "Bearer access-first-1"
      ? Response.json({ error }, { status })
      : Response.json({ id: "resp", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "second" }] }] }) });
    const result = await withSessionAffinity("rotation", () => completeWithProvider({ ...request, provider: "supergrok" }, {
      maxRetries: 0, retryRateLimits: false, allowProviderFallback: false, adoptFallback: false,
    }));
    const sent = callsTo(calls, RESPONSES);
    expect(result).toMatchObject({ provider: "supergrok", text: "second" });
    expect(sent.map(({ headers }) => headers.get("authorization"))).toEqual(["Bearer access-first-1", "Bearer access-second-1"]);
    expect(sent[1]!.text).toBe(sent[0]!.text);
    await vi.waitFor(async () => expect((await getProviderKeys("supergrok")).activeIndex).toBe(1));
  });

  it("drops reasoning another account cannot decrypt without losing the tool result", async () => {
    await storeSupergrokAccount(fixtureCredential("replay"));
    const calls = stubXai({ [RESPONSES]: [
      Response.json({ id: "resp", status: "completed", output: [reasoning, toolCall] }),
      Response.json({ error: "Could not decrypt the provided encrypted_content" }, { status: 400 }),
      Response.json({ id: "resp", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Norway." }] }] }),
    ] });
    const options = { maxRetries: 0, allowProviderFallback: false };
    const first = await completeWithProvider({ ...request, provider: "supergrok" }, options);
    const next: ChatMessage[] = [...messages, {
      role: "assistant", content: first.text, toolCalls: first.toolCalls,
      responsesReplay: first.responsesReplay, reasoningArtifacts: first.reasoningArtifacts,
    }, { role: "tool", content: "Norway", toolCallId: "call_1" }];
    expect((await completeWithProvider({ ...request, provider: "supergrok", messages: next }, options)).text).toBe("Norway.");
    const sent = callsTo(calls, RESPONSES).map(({ text }) => text);
    expect(sent[1]).toContain(reasoning.encrypted_content);
    expect(sent[2]).not.toContain(reasoning.encrypted_content);
    expect(sent[2]).toContain('"output":"Norway"');
  });

  it("adopts the current Grok client version when xAI raises its minimum", async () => {
    const calls = stubXai({
      [RESPONSES]: [Response.json({ error: "upgrade" }, { status: 426 }), completedStream("ok")],
      "/@xai-official/grok/latest": Response.json({ version: "99.0.0" }),
    });
    expect((await complete()).text).toBe("ok");
    expect(callsTo(calls, RESPONSES)[1]!.headers.get("x-grok-client-version")).toBe("99.0.0");
  });

  it("asks for sign-in instead of sending an xAI API key to the subscription backend", async () => {
    const calls = stubXai({});
    await expect(supergrokProvider.complete(request, { apiKey: "xai-secret" })).rejects.toThrow(/clai auth supergrok/);
    expect(calls).toHaveLength(0);
  });
});

describe("Grok subscription catalog", () => {
  it("takes unknown models, context limits, efforts and vision from the live catalog", async () => {
    stubXai({});
    expect(await supergrokProvider.listModels!(auth)).toEqual([MODEL, "grok-4.6"]);
    expect(effectiveContextWindowTokens("supergrok", MODEL)).toBe(750_000);
    expect(displayReasoningEfforts("supergrok", MODEL)).toEqual(["max", "high", "low"]);
    expect(displayReasoningEfforts("supergrok", "grok-4.6")).toEqual(["high", "low"]);
    expect(modelSupportsVision("supergrok", MODEL)).toBe(true);
  });

  it("fills missing details from the second live endpoint and follows server changes on refresh", async () => {
    stubXai({
      "/v1/models-v2": [Response.json({ data: [{ id: "grok-text" }] }), Response.json({ data: [{ id: "grok-text", contextWindow: 90_000 }] })],
      "/v1/models": () => Response.json({ data: [{ id: "grok-text", context_length: 64_000, input_modalities: ["text"], capabilities: { reasoning_effort: ["low"] } }] }),
    });
    await supergrokProvider.listModels!(auth);
    expect(effectiveContextWindowTokens("supergrok", "grok-text")).toBe(64_000);
    expect(displayReasoningEfforts("supergrok", "grok-text")).toEqual(["low"]);
    expect(modelSupportsVision("supergrok", "grok-text")).toBe(false);
    invalidateModelLists("supergrok");
    await supergrokProvider.listModels!(auth);
    expect(effectiveContextWindowTokens("supergrok", "grok-text")).toBe(90_000);
  });

  it("works when only one catalog endpoint responds and reports a total outage", async () => {
    const down = () => new Response("down", { status: 503 });
    stubXai({ "/v1/models-v2": down, "/v1/models": () => Response.json(LIVE_MODELS) });
    expect(await supergrokProvider.listModels!(auth)).toContain(MODEL);
    invalidateModelLists("supergrok");
    stubXai({ "/v1/models-v2": down, "/v1/models": down });
    await expect(supergrokProvider.listModels!(auth)).rejects.toMatchObject({ status: 503 });
  });

  it("falls back to a listed model when the built-in default is retired", async () => {
    stubXai({ "/v1/models-v2": Response.json({ data: [{ id: "grok-next" }] }) });
    await supergrokProvider.listModels!(auth);
    expect(defaultModels.supergrok).toBe("grok-next");
  });

  it("stays separate from the API-key Grok provider", () => {
    expect(normalizeProvider("grok")).toBe("grok");
    expect(normalizeProvider("xai")).toBe("grok");
    expect(normalizeProvider("SuperGrok")).toBe("supergrok");
    expect(grokProvider).toMatchObject({ id: "grok", envVar: "XAI_API_KEY" });
    expect(grokProvider.validateKey(auth.apiKey)).toBe(false);
    expect(supergrokProvider.validateKey("xai-secret")).toBe(false);
  });
});

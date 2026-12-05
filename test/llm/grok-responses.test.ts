import { afterEach, describe, expect, it, vi } from "vitest";
import { grokProvider } from "../../src/llm/grok.js";
import { withSessionAffinity } from "../../src/llm/session-affinity.js";
import type { ChatMessage, CompletionRequest, CompletionResult, ToolDefinition } from "../../src/types.js";

const auth = { apiKey: "xai-fixture-primary" };
const spare = "xai-fixture-spare";

vi.mock("../../src/store/keys.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/store/keys.js")>();
  return {
    ...actual,
    getProviderKeys: async () => ({ keys: [auth.apiKey, spare].map((value) => ({ id: value, value, createdAt: 0 })), activeIndex: 0, source: "fallback" }),
    markProviderKeySuccess: vi.fn(async () => {}),
  };
});

const tools: ToolDefinition[] = [{ name: "lookup.city", wireName: "lookup_city", description: "Look up a city", parameters: { type: "object", properties: {} } }];
const summary = "I will check the city.";
const reasoning = { type: "reasoning", id: "rs_grok", summary: [{ type: "summary_text", text: summary }], encrypted_content: "opaque_ciphertext_from_xai" };
const call = { type: "function_call", id: "fc_item", call_id: "call_lookup", name: "lookup_city", arguments: '{ "city": "Oslo" }', status: "completed" };
const answer = { type: "message", id: "msg_grok", role: "assistant", content: [{ type: "output_text", text: "Norway." }] };
const usage = { input_tokens: 2048, input_tokens_details: { cached_tokens: 1536 }, output_tokens: 32, output_tokens_details: { reasoning_tokens: 20 }, total_tokens: 2080 };
const initial: ChatMessage[] = [
  { role: "system", content: "Answer from evidence." },
  { role: "user", content: "Where is this?", images: [{ mediaType: "image/png", dataBase64: "iVBORw0KGgo=" }] },
  { role: "system", content: "REQUEST CONTEXT\nCurrent request metadata" },
];
const request: CompletionRequest = { messages: initial, tools, thinking: { enabled: true, effort: "xhigh" }, toolChoice: { type: "function", name: "lookup.city" }, parallelToolCalls: false };

function continuation(original: ChatMessage[], result: CompletionResult): ChatMessage[] {
  return [...original, {
    role: "assistant", content: result.text, toolCalls: result.toolCalls,
    responsesReplay: result.responsesReplay, reasoningArtifacts: result.reasoningArtifacts,
  }];
}

function jsonResponse(output: unknown[]) {
  return Response.json({ id: "resp_grok", status: "completed", output, usage });
}

function sse(events: readonly Record<string, unknown>[], keepOpen = false) {
  return new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")));
    if (!keepOpen) controller.close();
  } }), { headers: { "content-type": "text/event-stream" } });
}

function capture(...responses: Response[]) {
  const calls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const metadata = { id: "grok-4.7", context_length: 500_000, input_modalities: ["text", "image"], capabilities: { reasoning_effort: ["low", "medium", "high", "xhigh"] } };
    if (url.endsWith("/language-models")) return Response.json({ models: [metadata] });
    if (url.endsWith("/models")) return Response.json({ data: [metadata] });
    calls.push({ url, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
    const next = responses.shift();
    if (!next) throw new Error("Unexpected Grok request");
    return next;
  }));
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe("Grok Responses API", () => {
  it("streams vision and native calls, then replays exact items and call IDs in a cached continuation", async () => {
    const calls = capture(sse([
      { type: "response.reasoning_summary_text.delta", delta: summary },
      { type: "response.output_item.done", output_index: 0, item: reasoning },
      { type: "response.output_item.added", output_index: 1, item: { ...call, arguments: "" } },
      { type: "response.function_call_arguments.delta", item_id: call.id, delta: call.arguments },
      { type: "response.output_item.done", output_index: 1, item: call },
      { type: "response.completed", response: { id: "resp_tool", status: "completed", usage } },
    ], true), jsonResponse([reasoning, answer]), jsonResponse([answer]));
    const onStreamEvent = vi.fn();
    await withSessionAffinity("first-grok-session", async () => {
      const result = await grokProvider.stream!({ ...request, onStreamEvent }, auth, vi.fn());
      expect(result.toolCalls).toMatchObject([{ id: call.call_id, name: "lookup.city", args: { city: "Oslo" } }]);
      expect(result.usage).toMatchObject({ promptTokens: 2048, cachedPromptTokens: 1536, reasoningTokens: 20 });
      expect(onStreamEvent).toHaveBeenCalledWith({ type: "reasoning_delta", text: summary });
      const messages = [...continuation(initial, result), { role: "tool" as const, content: "Norway", toolCallId: call.call_id }];
      const final = await grokProvider.complete({ ...request, messages }, auth);
      expect(final.text).toBe("Norway.");
      await grokProvider.complete({ ...request, messages: [...continuation(messages, final), { role: "user", content: "Are you sure?" }] }, auth);
    });
    const [start, next, followup] = calls.map(({ body }) => body);
    expect(calls[0]?.url).toBe("https://api.x.ai/v1/responses");
    expect(calls[0]?.headers.get("authorization")).toBe(`Bearer ${auth.apiKey}`);
    expect(calls[0]?.headers.get("x-session-id")).toBeNull();
    expect(start).toMatchObject({ model: "grok-4.7", store: false, include: ["reasoning.encrypted_content"], stream: true,
      reasoning: { effort: "xhigh" }, tool_choice: { type: "function", name: "lookup_city" }, parallel_tool_calls: false,
      input: [expect.any(Object), { role: "user", content: expect.arrayContaining([{ type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=", detail: "high" }]) }, expect.any(Object)],
    });
    expect(next).not.toHaveProperty("previous_response_id");
    expect(next).toMatchObject({ tools: start?.tools, prompt_cache_key: start?.prompt_cache_key });
    expect(next?.input).toEqual([...(start?.input as object[]), reasoning, call, { type: "function_call_output", call_id: call.call_id, output: "Norway" }]);
    expect(followup?.input).toEqual([...(next?.input as object[]), reasoning, answer, expect.objectContaining({ role: "user" })]);
  });

  it("isolates affinity by session and never replays a different endpoint's ciphertext", async () => {
    const calls = capture(jsonResponse([reasoning, answer]), jsonResponse([answer]), jsonResponse([answer]));
    const result = await withSessionAffinity("grok-1", () => grokProvider.complete(request, auth));
    const messages = continuation(initial, result);
    await withSessionAffinity("grok-1", () => grokProvider.complete({ ...request, messages }, { ...auth, baseUrl: "https://other.example/v1" }));
    await withSessionAffinity("grok-2", () => grokProvider.complete(request, auth));
    expect(calls[1]?.body.prompt_cache_key).toBe(calls[0]?.body.prompt_cache_key);
    expect(JSON.stringify(calls[1]?.body)).not.toContain(reasoning.encrypted_content);
    expect(calls[2]?.body.prompt_cache_key).not.toBe(calls[0]?.body.prompt_cache_key);
  });

  it.each([
    [401, "invalid API key"],
    [429, "rate limited"],
    [404, "The model grok-4.7 does not exist or your team fixture-team does not have access to it."],
  ])("rotates through the real router after HTTP %d without changing the serialized prefix", async (status, message) => {
    const { completeWithProvider } = await import("../../src/llm/router.js");
    const first = Response.json({ error: message }, { status });
    const calls = capture(first, jsonResponse([answer]));
    const result = await withSessionAffinity("grok-rotation", () => completeWithProvider({ ...request, provider: "grok" }, {
      maxRetries: 0, retryRateLimits: false, allowProviderFallback: false, adoptFallback: false,
    }));
    expect(result).toMatchObject({ provider: "grok", text: "Norway." });
    expect(calls.map(({ headers }) => headers.get("authorization"))).toEqual([`Bearer ${auth.apiKey}`, `Bearer ${spare}`]);
    expect(calls[1]?.body).toEqual(calls[0]?.body);
    expect(result.operationUsage?.attempts).toHaveLength(2);
  });

  it("recovers provider-rejected encrypted reasoning without dropping the tool result", async () => {
    const { completeWithProvider } = await import("../../src/llm/router.js");
    const rejected = Response.json({ error: "Could not decrypt the provided encrypted_content" }, { status: 400 });
    const calls = capture(jsonResponse([reasoning, call]), rejected, jsonResponse([answer]));
    const first = await grokProvider.complete(request, auth);
    const messages = [...continuation(initial, first), { role: "tool" as const, content: "Norway", toolCallId: call.call_id }];
    const result = await completeWithProvider({ ...request, messages, provider: "grok" }, { maxRetries: 0, allowProviderFallback: false });
    expect(result.text).toBe("Norway.");
    expect(JSON.stringify(calls[1]?.body)).toContain(reasoning.encrypted_content);
    expect(JSON.stringify(calls[2]?.body)).not.toContain(reasoning.encrypted_content);
    expect(calls[2]?.body.input).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "function_call", call_id: call.call_id }),
      { type: "function_call_output", call_id: call.call_id, output: "Norway" },
    ]));
  });

  it("omits off on a mandatory model, sends none when supported, and rejects truncated streams", async () => {
    const calls = capture(jsonResponse([answer]), jsonResponse([answer]), sse([{ type: "response.output_text.delta", delta: "partial" }]));
    const off = { ...request, thinking: { enabled: false, effort: "none" as const } };
    await grokProvider.complete(off, auth);
    await grokProvider.complete({ ...off, model: "grok-4.3" }, auth);
    await expect(grokProvider.stream!(request, auth, vi.fn())).rejects.toThrow(/terminal proof/i);
    expect(calls[0]?.body).not.toHaveProperty("reasoning");
    expect(calls[1]?.body.reasoning).toEqual({ effort: "none" });
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { freeProvider } from "../src/llm/free.js";
import type { CompletionRequest } from "../src/types.js";

const chatUrl = "https://opencode.ai/inference/v1/chat/completions";
const problem = "Upstream request failed: [validation_error] Validation failed: input/7/output: must be string; input/7/output: must be array; input/7/output: must match a schema in anyOf";

const tools: NonNullable<CompletionRequest["tools"]> = [{
  name: "lookup_city",
  wireName: "lookup_city",
  description: "Look up a city",
  parameters: { type: "object", properties: {} },
}];

function lookupRequest(model: string): CompletionRequest {
  return {
    model,
    tools,
    messages: [
      { role: "user", content: "What is the city?" },
      {
        role: "assistant",
        content: "I'll look it up.",
        toolCalls: [{ id: "call_city", name: "lookup_city", args: {} }],
      },
      { role: "tool", name: "lookup_city", toolCallId: "call_city", content: '{"city":"Oslo"}' },
    ],
  };
}

function mockGateway(rejection?: string) {
  const messages: Array<Array<{ role: string; content: unknown }>> = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe(chatUrl);
    const body = JSON.parse(String(init.body));
    messages.push(body.messages);
    expect(body.tools).toContainEqual(expect.objectContaining({ function: expect.objectContaining({ name: "lookup_city" }) }));
    if (rejection && body.messages.some((message: { role: string }) => message.role === "tool")) {
      return Response.json({ error: { message: rejection, type: "server_error", param: null, code: "upstream_error" } }, { status: 400 });
    }
    return new Response(
      'data: {"choices":[{"delta":{"content":"Oslo"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  vi.stubGlobal("fetch", fetch);
  return { fetch, messages };
}

afterEach(() => vi.unstubAllGlobals());

describe("Free 1 translated tool history", () => {
  it("keeps the existing portable history policy for Savant models still on Chat Completions", async () => {
    const model = "free-1/subq-savant-test-free";
    const gateway = mockGateway(problem);
    const onToken = vi.fn();
    const result = await freeProvider.stream(lookupRequest(model), {}, onToken);
    expect(result).toMatchObject({ model, text: "Oslo" });
    expect(gateway.fetch).toHaveBeenCalledTimes(1);
    expect(gateway.messages[0]?.slice(-2)).toMatchObject([
      { role: "assistant", content: "I'll look it up.\n\n[Tool call: lookup_city · call_city]\n{}" },
      { role: "user", content: "[Tool result: lookup_city · call_city]\n{\"city\":\"Oslo\"}" },
    ]);
    expect(onToken.mock.calls.flat().join("")).toBe("Oslo");
  });

  it("recovers once from the same gateway schema error on another Free 1 model", async () => {
    const gateway = mockGateway(problem);
    await expect(freeProvider.complete(lookupRequest("free-1/future-model-free"), {})).resolves.toMatchObject({ text: "Oslo" });
    expect(gateway.fetch).toHaveBeenCalledTimes(2);
    expect(gateway.messages[0]?.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_city", content: '{"city":"Oslo"}' });
    expect(gateway.messages[1]?.at(-1)).toMatchObject({ role: "user", content: "[Tool result: lookup_city · call_city]\n{\"city\":\"Oslo\"}" });
  });

  it("keeps the native tool history on unaffected Free 1 models", async () => {
    const gateway = mockGateway();
    await freeProvider.complete(lookupRequest("free-1/hy3-free"), {});
    expect(gateway.fetch).toHaveBeenCalledTimes(1);
    expect(gateway.messages[0]?.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_city", content: '{"city":"Oslo"}' });
  });

  it("does not retry an unrelated HTTP 400", async () => {
    const gateway = mockGateway("Validation failed: input/0/role");
    await expect(freeProvider.complete(lookupRequest("free-1/hy3-free"), {})).rejects.toMatchObject({ status: 400 });
    expect(gateway.fetch).toHaveBeenCalledTimes(1);
  });
});

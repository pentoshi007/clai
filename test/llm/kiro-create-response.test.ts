import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildKiroRequestBody,
  kiroProvider,
  resetKiroModelCacheForTesting,
} from "../../src/llm/kiro.js";
import { withGenerationSubmission } from "../../src/llm/generation-submission.js";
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

const KEY = "kiro-create-response-test-key";

function controllableSse() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(inner) {
      controller = inner;
    },
  });
  const encoder = new TextEncoder();
  return {
    stream,
    push(event: unknown) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
    },
    close() {
      controller.close();
    },
  };
}

function sseResponse(stream: ReadableStream<Uint8Array>): Response {
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

function stubGeneration(
  handler: (input: unknown, init?: RequestInit) => Response | Promise<Response>,
) {
  return installKiroFetch(async (input, init) => {
    if (isKiroCatalogRequest(input, init)) return kiroCatalogResponse([]);
    if (isKiroFeatureConfigRequest(init)) return kiroFeatureConfigResponse(true);
    return handler(input, init);
  });
}

const KIRO_OS_NAME =
  ({ darwin: "macos", win32: "windows" } as Record<string, string>)[process.platform] ??
  process.platform;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetKiroModelCacheForTesting();
});

describe("Kiro CreateResponse protocol", () => {
  it("sends the kiro-cli 3.14.0 identity and the /v1/responses body", async () => {
    let captured: { url: string; headers: Headers; body: Record<string, unknown> } | undefined;
    stubGeneration((input, init) => {
      captured = {
        url: String(input),
        headers: new Headers(init?.headers),
        body: requestBody(init),
      };
      return kiroSseResponse([
        { type: "response.output_text.delta", delta: "hi" },
        { type: "response.completed", response: { status: "completed" } },
      ]);
    });

    const result = await kiroProvider.complete(
      {
        model: "claude-sonnet-4.5",
        messages: [
          { role: "system", content: "be brief" },
          { role: "user", content: "hello" },
        ],
        tools: [{
          name: "fs_read",
          wireName: "fs_read",
          description: "read a file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        }],
      },
      { apiKey: KEY },
    );

    expect(result.text).toBe("hi");
    expect(result.api).toBe("create-response");
    expect(captured?.url).toBe("https://runtime.us-east-1.kiro.dev/v1/responses");
    expect(captured?.headers.get("content-type")).toBe("application/json");
    expect(captured?.headers.get("accept-encoding")).toBe("identity");
    expect(captured?.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(captured?.headers.get("x-amzn-kiro-origin")).toBe("KIRO_CLI");
    expect(captured?.headers.get("x-amzn-codewhisperer-optout")).toBe("true");
    expect(captured?.headers.get("x-amzn-kiro-attempt")).toBe("1;max=3");
    expect(captured?.headers.get("x-amzn-kiro-fallback")).toBe("0;max=0");
    expect(captured?.headers.get("user-agent")).toBe(
      "KiroCLI/3.14.0 KAS/0.66.182 os/" + KIRO_OS_NAME +
        " md/appVersion-3.14.0 app/AmazonQ-For-CLI acp-client/kiro-cli",
    );

    expect(captured?.body.model).toBe("claude-sonnet-4.5");
    expect(captured?.body.stream).toBe(true);
    expect(captured?.body.origin).toBe("KIRO_CLI");
    expect(captured?.body.instructions).toBeUndefined();
    expect(captured?.body.input).toEqual([
      { role: "user", content: "be brief" },
      { role: "assistant", content: "I will follow these instructions." },
      { role: "user", content: "hello" },
    ]);
    expect(captured?.body.tools).toEqual([{
      type: "function",
      name: "fs_read",
      description: "read a file",
      parameters: { type: "object", properties: { path: { type: "string" } } },
    }]);
    const metadata = captured?.body.metadata as Record<string, string>;
    expect(metadata["kiro:agent_mode"]).toBe("default-v2");
    expect(metadata["kiro:mode_identifier"]).toBe("default-v2");
    expect(metadata["kiro:conversation_id"]).toBe(metadata["kiro:root_conversation_id"]);
    expect(metadata["kiro:agent_continuation_id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("forwards text, reasoning and tool deltas before the stream closes", async () => {
    const sse = controllableSse();
    stubGeneration(() => sseResponse(sse.stream));

    const tokens: string[] = [];
    const reasoning: string[] = [];
    const toolDeltas: Array<{ id: string; argumentsBytes: number }> = [];
    const pending = kiroProvider.stream(
      {
        model: "claude-sonnet-4.5",
        messages: [{ role: "user", content: "go" }],
        onStreamEvent: (event) => {
          if (event.type === "reasoning_delta") reasoning.push(event.text);
        },
        onToolCallDelta: (delta) => {
          toolDeltas.push({ id: delta.id, argumentsBytes: delta.argumentsBytes });
        },
      },
      { apiKey: KEY },
      (token) => tokens.push(token),
    );

    await settle();
    expect(tokens).toEqual([]);

    sse.push({ type: "response.output_text.delta", delta: "Hel" });
    await settle();
    expect(tokens).toEqual(["Hel"]);

    sse.push({ type: "response.reasoning_text.delta", delta: "thinking" });
    await settle();
    expect(reasoning).toEqual(["thinking"]);

    sse.push({
      type: "response.output_item.added",
      item: { type: "function_call", call_id: "call_1", name: "fs_read", arguments: "" },
    });
    sse.push({ type: "response.function_call_arguments.delta", delta: '{"path":"a"}' });
    await settle();
    expect(toolDeltas.at(-1)?.id).toBe("call_1");
    expect(toolDeltas.at(-1)?.argumentsBytes).toBe(12);

    sse.push({ type: "response.output_text.delta", delta: "lo" });
    sse.push({ type: "response.function_call_arguments.done" });
    sse.push({ type: "response.completed", response: { status: "completed" } });
    sse.close();

    const result = await pending;
    expect(tokens).toEqual(["Hel", "lo"]);
    expect(result.text).toBe("Hello");
    expect(result.finishReason).toBe("tool_calls");
    expect(result.toolCalls).toEqual([{
      id: "call_1",
      name: "fs.read",
      args: { path: "a" },
      rawArguments: '{"path":"a"}',
    }]);
  });

  it("round-trips assistant tool calls and tool results", async () => {
    let body: Record<string, unknown> | undefined;
    stubGeneration((_input, init) => {
      body = requestBody(init);
      return kiroSseResponse([
        { type: "response.output_text.delta", delta: "done" },
        { type: "response.completed", response: { status: "completed" } },
      ]);
    });

    await kiroProvider.complete(
      {
        model: "claude-sonnet-4.5",
        messages: [
          { role: "user", content: "read both" },
          {
            role: "assistant",
            content: "",
            toolCalls: [
              { id: "call_a", name: "fs_read", args: { path: "a" } },
              { id: "call_b", name: "fs_read", args: { path: "b" } },
            ],
          },
          { role: "tool", toolCallId: "call_a", content: "A" },
          { role: "tool", toolCallId: "call_b", content: "B" },
          { role: "user", content: "summarize" },
        ],
      },
      { apiKey: KEY },
    );

    expect(body?.input).toEqual([
      { role: "user", content: "read both" },
      { type: "function_call", call_id: "call_a", name: "fs_read", arguments: '{"path":"a"}' },
      { type: "function_call", call_id: "call_b", name: "fs_read", arguments: '{"path":"b"}' },
      { type: "function_call_output", call_id: "call_a", output: "A" },
      { type: "function_call_output", call_id: "call_b", output: "B" },
      { role: "user", content: "summarize" },
    ]);
  });

  it("serializes images as input_image data URLs", async () => {
    let body: Record<string, unknown> | undefined;
    stubGeneration((_input, init) => {
      body = requestBody(init);
      return kiroSseResponse([
        { type: "response.output_text.delta", delta: "seen" },
        { type: "response.completed", response: { status: "completed" } },
      ]);
    });

    await kiroProvider.complete(
      {
        model: "claude-sonnet-4.5",
        messages: [{
          role: "user",
          content: "what is this",
          images: [{ mediaType: "image/png", dataBase64: "QUJD" }],
        }],
      },
      { apiKey: KEY },
    );

    expect(body?.input).toEqual([{
      role: "user",
      content: [
        { type: "input_text", text: "what is this" },
        { type: "input_image", image_url: "data:image/png;base64,QUJD" },
      ],
    }]);
  });

  it("maps terminal usage, credits and incomplete reasons", async () => {
    stubGeneration(() => kiroSseResponse([
      { type: "response.output_text.delta", delta: "partial" },
      {
        type: "response.incomplete",
        response: {
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          usage: {
            "kiro:context_usage_percentage": 42,
            "kiro:credits": { value: 0.5, unit: "credit", unit_plural: "credits" },
          },
        },
      },
    ]));

    const result = await kiroProvider.complete(
      { model: "claude-sonnet-4.5", messages: [{ role: "user", content: "long" }] },
      { apiKey: KEY },
    );

    expect(result.finishReason).toBe("length");
    expect(result.usage?.charges).toEqual([{ amount: 0.5, unit: "credits" }]);
  });

  it("omits legacy thinking tags on CreateResponse user turns to match kiro-cli 3.14.0", async () => {
    let body: Record<string, unknown> | undefined;
    stubGeneration((_input, init) => {
      body = requestBody(init);
      return kiroSseResponse([
        { type: "response.output_text.delta", delta: "ok" },
        { type: "response.completed", response: { status: "completed" } },
      ]);
    });

    await kiroProvider.complete(
      {
        model: "claude-sonnet-4.5-thinking",
        messages: [{ role: "user", content: "solve it" }],
        thinking: { enabled: true, effort: "max" },
      },
      { apiKey: KEY },
    );

    const input = body?.input as Array<{ role: string; content: string }>;
    expect(input[0]?.content).toBe("solve it");
    expect(body?.reasoning).toBeUndefined();
  });

  it("splits thinking tags that arrive across SSE deltas", async () => {
    stubGeneration(() => kiroSseResponse([
      { type: "response.output_text.delta", delta: "<think" },
      { type: "response.output_text.delta", delta: "ing>\nplan" },
      { type: "response.output_text.delta", delta: "</think" },
      { type: "response.output_text.delta", delta: "ing>answer" },
      { type: "response.completed", response: { status: "completed" } },
    ]));

    const reasoning: string[] = [];
    const result = await kiroProvider.complete(
      {
        model: "claude-sonnet-4.5",
        messages: [{ role: "user", content: "go" }],
        onStreamEvent: (event) => {
          if (event.type === "reasoning_delta") reasoning.push(event.text);
        },
      },
      { apiKey: KEY },
    );

    expect(reasoning.join("")).toBe("\nplan");
    expect(result.text).toBe("answer");
    expect(result.reasoningBlock?.text).toBe("plan");
  });

  it("falls back to the legacy endpoint when the operation is missing", async () => {
    const urls: string[] = [];
    stubGeneration((input) => {
      urls.push(String(input));
      if (isKiroCreateResponseRequest(input)) {
        return new Response("not found", { status: 404 });
      }
      return kiroStreamResponse([
        encodeKiroFrame(
          { ":event-type": "assistantResponseEvent" },
          { content: "legacy" },
        ),
      ]);
    });

    const result = await kiroProvider.complete(
      { model: "claude-sonnet-4.5", messages: [{ role: "user", content: "hi" }] },
      { apiKey: KEY },
    );

    expect(result.api).toBe("generate-assistant-response");
    expect(urls.some((url) => url.endsWith("/v1/responses"))).toBe(true);
    expect(urls.some((url) => url.includes("generateAssistantResponse") || url === "https://runtime.us-east-1.kiro.dev/")).toBe(true);
  });
});

describe("Kiro prompt caching", () => {
  it("keeps the conversation identity and system prefix stable across turns", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    stubGeneration((_input, init) => {
      bodies.push(requestBody(init));
      return kiroSseResponse([
        { type: "response.output_text.delta", delta: "ok" },
        { type: "response.completed", response: { status: "completed" } },
      ]);
    });

    const system = "You are a careful engineer.";
    const first = "first question";
    await kiroProvider.complete(
      {
        model: "claude-sonnet-4.5",
        messages: [{ role: "system", content: system }, { role: "user", content: first }],
      },
      { apiKey: KEY },
    );
    await kiroProvider.complete(
      {
        model: "claude-sonnet-4.5",
        messages: [
          { role: "system", content: system },
          { role: "user", content: first },
          { role: "assistant", content: "answer" },
          { role: "user", content: "follow up" },
        ],
      },
      { apiKey: KEY },
    );

    const firstMeta = bodies[0]?.metadata as Record<string, string>;
    const secondMeta = bodies[1]?.metadata as Record<string, string>;
    expect(secondMeta["kiro:conversation_id"]).toBe(firstMeta["kiro:conversation_id"]);
    expect(secondMeta["kiro:root_conversation_id"]).toBe(firstMeta["kiro:root_conversation_id"]);

    const firstInput = bodies[0]?.input as Array<{ role: string; content: string }>;
    const secondInput = bodies[1]?.input as Array<{ role: string; content: string }>;
    expect(firstInput.map((item) => item.content))
      .toEqual([system, "I will follow these instructions.", first]);
    expect(secondInput.slice(0, firstInput.length)).toEqual(firstInput);
  });

  it("reports cache read and write tokens from legacy metrics", async () => {
    stubGeneration((input) => {
      if (isKiroCreateResponseRequest(input)) {
        return new Response("not found", { status: 404 });
      }
      return kiroStreamResponse([
        encodeKiroFrame({ ":event-type": "assistantResponseEvent" }, { content: "cached" }),
        encodeKiroFrame(
          { ":event-type": "metricsEvent" },
          {
            inputTokens: 1200,
            outputTokens: 40,
            cacheReadInputTokens: 900,
            cacheWriteInputTokens: 100,
          },
        ),
      ]);
    });

    const result = await kiroProvider.complete(
      { model: "claude-sonnet-4.5", messages: [{ role: "user", content: "hi" }] },
      { apiKey: KEY },
    );

    expect(result.usage?.promptTokens).toBe(1200);
    expect(result.usage?.completionTokens).toBe(40);
    expect(result.usage?.cachedPromptTokens).toBe(900);
    expect(result.usage?.cacheCreationTokens).toBe(100);
    expect(result.usage?.uncachedPromptTokens).toBe(300);
  });

  it("unwraps nested response.failed errors and preserves x-request-id", async () => {
    stubGeneration(() => new Response(
      `data: ${JSON.stringify({
        type: "response.failed",
        response: {
          error: {
            type: "too_many_requests",
            code: "rate_limit_exceeded",
            message: "rate limited",
          },
        },
      })}\n\n`,
      {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "x-request-id": "req-fallback-1",
        },
      },
    ));

    await expect(
      kiroProvider.complete(
        { model: "claude-sonnet-4.5", messages: [{ role: "user", content: "hi" }] },
        { apiKey: KEY },
      ),
    ).rejects.toMatchObject({
      message: "rate limited",
      status: 429,
      body: expect.stringContaining('"requestId":"req-fallback-1"'),
    });
  });

  it("maps typed SSE stream errors without masking promoted error codes", async () => {
    const cases: Array<[Record<string, unknown>, number]> = [
      [{ type: "error", code: "invalid_request", message: "bad input" }, 400],
      [{ type: "error", error: { code: "context_length_exceeded", message: "too long" } }, 413],
      [{ type: "error", error: { code: "model_not_found", message: "missing" } }, 404],
      [{ type: "error", error: { code: "credit_balance_exhausted", message: "empty" } }, 402],
      [{ type: "error", error: { code: "kiro:model_requires_user_opt_in", message: "opt in" } }, 403],
      [{ type: "error", error: { code: "server_is_overloaded", message: "busy" } }, 503],
      [{ type: "error", error: { type: "model_error", message: "boom" } }, 500],
      [{ type: "error", error: { code: "invalid_argument", message: "bad arg" } }, 400],
      [{ type: "error", error: { code: "custom_unmapped", message: "unknown" } }, 502],
    ];
    for (const [event, expectedStatus] of cases) {
      stubGeneration(() => kiroSseResponse([event]));
      await expect(
        kiroProvider.complete(
          { model: "claude-sonnet-4.5", messages: [{ role: "user", content: "hi" }] },
          { apiKey: KEY },
        ),
      ).rejects.toMatchObject({ status: expectedStatus });
    }
  });

  it("does not attempt credential refresh on kiro:model_requires_user_opt_in", async () => {
    const calls: string[] = [];
    installKiroFetch(async (input, init) => {
      calls.push(String(input));
      if (isKiroCatalogRequest(input, init)) return kiroCatalogResponse([]);
      if (isKiroFeatureConfigRequest(init)) return kiroFeatureConfigResponse(true);
      return kiroSseResponse([{
        type: "error",
        error: {
          code: "kiro:model_requires_user_opt_in",
          message: "enable this model in the Kiro console",
        },
      }]);
    });

    await expect(
      kiroProvider.complete(
        { model: "claude-sonnet-4.5", messages: [{ role: "user", content: "hi" }] },
        { apiKey: KEY, refreshToken: "aorAAAAAG-test-refresh" },
      ),
    ).rejects.toMatchObject({
      status: 403,
      message: "enable this model in the Kiro console",
      body: expect.stringContaining('"code":"kiro:model_requires_user_opt_in"'),
    });
    expect(calls.some((url) => url.includes("/refreshToken"))).toBe(false);
    expect(calls.filter((url) => url.endsWith("/v1/responses"))).toHaveLength(1);
  });

  it("streams response.reasoning_summary_text.delta live without duplicating raw reasoning deltas", async () => {
    const sse = controllableSse();
    stubGeneration(() => sseResponse(sse.stream));

    const reasoning: string[] = [];
    const pending = kiroProvider.stream(
      {
        model: "claude-opus-5.5",
        messages: [{ role: "user", content: "think" }],
        onStreamEvent: (event) => {
          if (event.type === "reasoning_delta") reasoning.push(event.text);
        },
      },
      { apiKey: KEY },
      () => {},
    );

    await settle();
    sse.push({ type: "response.output_item.added", item: { type: "reasoning" } });
    sse.push({ type: "response.reasoning_summary_text.delta", delta: "step 1 " });
    await settle();
    expect(reasoning).toEqual(["step 1 "]);

    sse.push({ type: "response.output_item.done", item: { type: "reasoning", summary: [{ type: "summary_text", text: "step 1 " }] } });
    sse.push({ type: "response.output_item.added", item: { type: "reasoning" } });
    sse.push({ type: "response.reasoning_text.delta", delta: "raw" });
    sse.push({ type: "response.reasoning_summary_text.delta", delta: "ignored duplicate" });
    sse.push({ type: "response.output_text.delta", delta: "done" });
    sse.push({ type: "response.completed", response: { status: "completed" } });
    sse.close();

    const result = await pending;
    expect(reasoning).toEqual(["step 1 ", "raw"]);
    expect(result.text).toBe("done");
  });

  it("falls back to reasoning item parts and output_text.done when no deltas were streamed", async () => {
    stubGeneration(() => kiroSseResponse([
      {
        type: "response.output_item.done",
        item: {
          type: "reasoning",
          summary: [{ type: "summary_text", text: "summary fallback" }],
          encrypted_content: JSON.stringify({ reasoningText: { text: "summary fallback", signature: "sig-1" } }),
        },
      },
      { type: "response.output_text.done", text: "final text" },
      { type: "response.completed", response: { status: "completed" } },
    ]));

    const result = await kiroProvider.complete(
      { model: "claude-opus-5.5", messages: [{ role: "user", content: "go" }] },
      { apiKey: KEY },
    );

    expect(result.text).toBe("final text");
    expect(result.reasoningBlock).toEqual({ text: "summary fallback", signature: "sig-1" });
  });

  it("reports prompt cache read and creation metrics from CreateResponse usage", async () => {
    stubGeneration(() => kiroSseResponse([
      { type: "response.output_text.delta", delta: "cached" },
      {
        type: "response.completed",
        response: {
          status: "completed",
          usage: {
            input_tokens: 2000,
            output_tokens: 50,
            input_tokens_details: { cached_tokens: 1500 },
            input_token_details: { cache_creation: 250 },
          },
        },
      },
    ]));

    const result = await kiroProvider.complete(
      { model: "claude-opus-5.5", messages: [{ role: "user", content: "hi" }] },
      { apiKey: KEY },
    );

    expect(result.usage).toMatchObject({
      promptTokens: 2000,
      completionTokens: 50,
      cachedPromptTokens: 1500,
      cacheCreationTokens: 250,
      uncachedPromptTokens: 500,
      exact: true,
    });
  });

  it("sends the system prompt as a leading history pair like kiro-cli", () => {
    const body = buildKiroRequestBody(
      {
        model: "claude-sonnet-4.5",
        messages: [
          { role: "system", content: "SYSTEM PREFIX" },
          { role: "user", content: "first" },
          { role: "assistant", content: "reply" },
          { role: "user", content: "second" },
        ],
      },
      { accessToken: "tok", authMethod: "builder-id" },
      "claude-sonnet-4.5",
      false,
      false,
    );
    const state = body.conversationState as {
      history: Array<{
        userInputMessage?: { content: string };
        assistantResponseMessage?: { content: string };
      }>;
      currentMessage: { userInputMessage: { content: string } };
    };
    expect(state.history.map((entry) =>
      entry.userInputMessage?.content ?? entry.assistantResponseMessage?.content,
    )).toEqual(["SYSTEM PREFIX", "I will follow these instructions.", "first", "reply"]);
    expect(state.currentMessage.userInputMessage.content).toBe("second");
  });

  it("acknowledges submission before streaming CreateResponse deltas so steered prompts precede replies", async () => {
    const sse = controllableSse();
    stubGeneration(() => sseResponse(sse.stream));

    const order: string[] = [];
    const pending = withGenerationSubmission(
      () => order.push("submitted"),
      () => kiroProvider.stream(
        {
          model: "claude-opus-5.5",
          messages: [{ role: "user", content: "steered" }],
          onStreamEvent: (event) => {
            if (event.type === "reasoning_delta") order.push(`reasoning:${event.text}`);
          },
        },
        { apiKey: KEY },
        (token) => order.push(`token:${token}`),
      ),
    );

    await settle();
    expect(order).toEqual(["submitted"]);

    sse.push({ type: "response.reasoning_text.delta", delta: "plan" });
    sse.push({ type: "response.output_text.delta", delta: "reply" });
    sse.push({ type: "response.completed", response: { status: "completed" } });
    sse.close();

    await pending;
    expect(order).toEqual(["submitted", "reasoning:plan", "token:reply"]);
  });

  it("does not acknowledge submission when CreateResponse returns an HTTP error", async () => {
    stubGeneration(() => new Response("server error", { status: 500 }));
    const acknowledged = vi.fn();

    await expect(
      withGenerationSubmission(
        acknowledged,
        () => kiroProvider.complete(
          { model: "claude-opus-5.5", messages: [{ role: "user", content: "steered" }] },
          { apiKey: KEY },
        ),
      ),
    ).rejects.toMatchObject({ status: 500 });
    expect(acknowledged).not.toHaveBeenCalled();
  });

  it("parses x-amzn-kiro-ratelimit-retry-after and retryAfterMilliseconds onto ProviderError", async () => {
    stubGeneration(() => new Response(
      JSON.stringify({ message: "throttled" }),
      { status: 429, headers: { "x-amzn-kiro-ratelimit-retry-after": "2500" } },
    ));
    await expect(
      kiroProvider.complete(
        { model: "claude-opus-5.5", messages: [{ role: "user", content: "hi" }] },
        { apiKey: KEY },
      ),
    ).rejects.toMatchObject({ status: 429, retryAfterSeconds: 2.5 });

    stubGeneration(() => new Response(
      JSON.stringify({ message: "throttled", retryAfterMilliseconds: 1500 }),
      { status: 429, headers: { "content-type": "application/json" } },
    ));
    await expect(
      kiroProvider.complete(
        { model: "claude-opus-5.5", messages: [{ role: "user", content: "hi" }] },
        { apiKey: KEY },
      ),
    ).rejects.toMatchObject({ status: 429, retryAfterSeconds: 1.5 });
  });

  it("maps compaction_required_for_model_handoff to HTTP 413", async () => {
    stubGeneration(() => kiroSseResponse([
      {
        type: "response.incomplete",
        response: {
          status: "incomplete",
          incomplete_details: { reason: "compaction_required_for_model_handoff" },
        },
      },
    ]));
    await expect(
      kiroProvider.complete(
        { model: "claude-opus-5.5", messages: [{ role: "user", content: "hi" }] },
        { apiKey: KEY },
      ),
    ).rejects.toMatchObject({ status: 413 });
  });

  it("warns and times out stalled streams via the idle watchdog", async () => {
    const prevWarn = process.env.KIRO_STREAM_IDLE_WARN_MS;
    const prevTimeout = process.env.KIRO_STREAM_IDLE_TIMEOUT_MS;
    process.env.KIRO_STREAM_IDLE_WARN_MS = "15";
    process.env.KIRO_STREAM_IDLE_TIMEOUT_MS = "50";
    try {
      const sse = controllableSse();
      stubGeneration(() => sseResponse(sse.stream));
      const statuses: string[] = [];
      await expect(
        kiroProvider.stream(
          { model: "claude-opus-5.5", messages: [{ role: "user", content: "hi" }] },
          { apiKey: KEY },
          () => {},
          (status) => statuses.push(status),
        ),
      ).rejects.toMatchObject({ status: 504 });
      expect(statuses.some((status) => status.includes("stalled"))).toBe(true);
      sse.close();
    } finally {
      if (prevWarn === undefined) delete process.env.KIRO_STREAM_IDLE_WARN_MS;
      else process.env.KIRO_STREAM_IDLE_WARN_MS = prevWarn;
      if (prevTimeout === undefined) delete process.env.KIRO_STREAM_IDLE_TIMEOUT_MS;
      else process.env.KIRO_STREAM_IDLE_TIMEOUT_MS = prevTimeout;
    }
  });

  it("repairs orphan tool results, unanswered tool calls, and leading assistant turns", () => {
    const body = buildKiroRequestBody(
      {
        model: "claude-sonnet-4.5",
        messages: [
          {
            role: "assistant",
            content: "calling",
            toolCalls: [
              { id: "call_answered", name: "a", args: {} },
              { id: "call_missing", name: "b", args: {} },
            ],
          },
          { role: "tool", toolCallId: "call_answered", content: "ok" },
          { role: "tool", toolCallId: "call_orphan", content: "stale" },
          { role: "user", content: "next" },
        ],
      },
      { accessToken: "tok", authMethod: "builder-id" },
      "claude-sonnet-4.5",
      false,
      false,
    );
    const state = body.conversationState as {
      history: Array<{
        userInputMessage?: { content: string };
        assistantResponseMessage?: { content: string };
      }>;
      currentMessage: {
        userInputMessage: {
          content: string;
          userInputMessageContext?: { toolResults?: Array<{ toolUseId: string; status: string; content: Array<{ text: string }> }> };
        };
      };
    };
    expect(state.history[0]?.userInputMessage?.content).toBe("Hello");
    expect(state.currentMessage.userInputMessage.userInputMessageContext?.toolResults).toEqual([
      { toolUseId: "call_answered", content: [{ text: "ok" }], status: "success" },
      {
        toolUseId: "call_missing",
        content: [{ text: "(No tool result was recorded for the preceding tool call.)" }],
        status: "error",
      },
    ]);
  });
});

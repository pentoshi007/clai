import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyStreamFailure, createStreamRecoveryState, planStreamRecovery } from "../src/agent/stream-recovery.js";
import { streamWithProvider } from "../src/llm/router.js";
import { subqProvider } from "../src/llm/subq.js";
import type { CompletionRequest } from "../src/types.js";

const auth = { apiKey: "test-subq-stream" };
const request: CompletionRequest = {
  model: "subq-savant-1.5",
  messages: [{ role: "user", content: "Test" }],
  tools: [{ name: "lookup", wireName: "lookup", description: "Look up", parameters: { type: "object" } }],
};
const call = { type: "function_call", id: "fc_0", call_id: "opaque_0", name: "lookup", arguments: '{"city":"Oslo"}', status: "completed" };
const partialCall = { ...call, status: "incomplete", arguments: '{"city":"Os' };
const message = (text: string) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
const delta = (text: string, output_index = 0) => ({ type: "response.output_text.delta", output_index, content_index: 0, delta: text });
const terminal = (...output: unknown[]) => ({ type: "response.completed", response: { status: "completed", output } });

function sse(events: unknown[], trailingNewline = true) {
  const frames = events.map((event) => `data: ${JSON.stringify(event)}`).join("\r\n\r\n");
  const bytes = new TextEncoder().encode(frames + (trailingNewline ? "\r\n\r\n" : ""));
  return new Response(new ReadableStream({ start(controller) {
    for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
    controller.close();
  } }), { headers: { "content-type": "text/event-stream" } });
}

async function stream(response: Response) {
  vi.stubGlobal("fetch", vi.fn(async () => response));
  const tokens: string[] = [];
  const notices: string[] = [];
  const result = await subqProvider.stream!(request, auth, (token) => tokens.push(token), (notice) => notices.push(notice));
  return { result, tokens, notices };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Savant Responses stream integrity", () => {
  it("fills the missing suffix from the final snapshot without replaying streamed text", async () => {
    const answer = "One 🌍 two three.";
    const { result, tokens } = await stream(sse([delta("One 🌍 "), terminal(message(answer))]));
    expect(tokens).toEqual(["One 🌍 ", "two three."]);
    expect(result).toMatchObject({ text: answer, finishReason: "stop" });
  });

  it("reconciles done frames per part and item, even with the same words and a sparse terminal event", async () => {
    const { result, tokens } = await stream(sse([
      delta("A"),
      { type: "response.output_text.done", output_index: 0, content_index: 0, text: "A. " },
      { type: "response.output_item.done", output_index: 0, item: message("A. ") },
      { type: "response.output_item.done", output_index: 1, item: { type: "reasoning", encrypted_content: "opaque" } },
      delta("A", 2),
      { type: "response.content_part.done", output_index: 2, content_index: 0, part: { type: "output_text", text: "A. " } },
      { ...delta("B", 2), content_index: 1 },
      { type: "response.output_item.done", output_index: 2, item: { ...message("A. "), content: [...message("A. ").content, ...message("B.").content] } },
      terminal(),
    ]));
    expect(tokens.join("")).toBe("A. A. B.");
    expect(result.text).toBe(tokens.join(""));
  });

  it("accepts a complete final JSON frame at EOF, even without a trailing newline", async () => {
    const { result, tokens } = await stream(sse([delta("Hello"), terminal(message("Hello!"))], false));
    expect(result.text).toBe("Hello!");
    expect(tokens.join("")).toBe(result.text);
  });

  it("uses the canonical completed message if the stream missed an interior chunk", async () => {
    const { result, tokens } = await stream(sse([delta("One "), delta("three"), terminal(message("One two three"))]));
    expect(result.text).toBe("One two three");
    expect(tokens.join("")).toBe("One three");
  });

  it("does not replay an anonymous delta on an item snapshot missing its index", async () => {
    const { result, tokens } = await stream(sse([
      { type: "response.output_text.delta", delta: "Hello" },
      { type: "response.output_item.done", item: { id: "msg_1", ...message("Hello!") } },
      terminal(),
    ]));
    expect(tokens.join("")).toBe("Hello!");
    expect(result.text).toBe("Hello!");
  });
});

describe("Savant connection failures", () => {
  it("treats unproven EOF as a recoverable disconnect, never a successful partial response", async () => {
    const error = await stream(sse([delta("unfinished")])).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ name: "PartialStreamError" });
    expect(classifyStreamFailure(error)).toBe("network");
    expect(planStreamRecovery({ state: createStreamRecoveryState(), error })).toMatchObject({ action: "retry", allowModelFallback: false });
  });

  it("preserves the disconnect through the router without replaying a request that emitted text", async () => {
    vi.stubEnv("SUBQ_API_KEY", auth.apiKey);
    const submit = vi.fn(() => sse([delta("Partial")]));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/models")
      ? Response.json({ data: [{ id: request.model }] })
      : submit()));
    const tokens: string[] = [];
    const failure = await streamWithProvider({ ...request, provider: "subq" }, (token) => tokens.push(token), {
      allowProviderFallback: false, maxRetries: 0, onStatus: vi.fn(),
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(classifyStreamFailure(failure)).toBe("network");
    expect(tokens.join("")).toBe("Partial");
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("does not convert an abort or a terminal error into a successful answer", async () => {
    const controller = new AbortController();
    vi.stubGlobal("fetch", vi.fn(async () => sse([delta("Partial"), terminal(message("Partial answer"))])));
    const pending = subqProvider.stream!({ ...request, signal: controller.signal }, auth, () => controller.abort());
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    const failed = { type: "response.completed", response: { status: "failed", error: { message: "Rejected" } } };
    await expect(stream(sse([delta("Partial"), failed]))).rejects.toThrow(/Rejected/);
  });
});

describe("Savant tool calls", () => {
  it("uses complete arguments and the provider's opaque call ID rather than truncated deltas", async () => {
    const { result } = await stream(sse([
      { type: "response.output_item.added", output_index: 0, item: { ...call, status: "in_progress", arguments: "" } },
      { type: "response.function_call_arguments.delta", item_id: call.id, delta: partialCall.arguments },
      terminal(call),
    ]));
    expect(result.toolCalls).toMatchObject([{ id: call.call_id, args: { city: "Oslo" }, rawArguments: call.arguments }]);
  });

  it("preserves capped text and usage but never dispatches unfinished arguments", async () => {
    const response = {
      status: "incomplete", incomplete_details: { reason: "max_output_tokens" },
      usage: { input_tokens: 5, output_tokens: 50 }, output: [message("A partial answer"), partialCall],
    };
    const { result, tokens } = await stream(sse([delta("A partial"), { type: "response.incomplete", response }]));
    expect(result).toMatchObject({ text: "A partial answer", finishReason: "length", usage: { completionTokens: 50 } });
    expect(tokens.join("")).toBe(result.text);
    expect(result.toolCalls).toBeUndefined();
  });

  it.each(["completed", "incomplete"])("rejects partial calls in %s JSON, JSON fallback and SSE", async (status) => {
    const response = {
      status, output: [message("Checking"), partialCall],
      ...(status === "incomplete" ? { incomplete_details: { reason: "content_filter" } } : {}),
    };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(response)));
    const complete = await subqProvider.complete(request, auth);
    const fallback = await stream(Response.json(response));
    const streamed = await stream(sse([{ type: `response.${status}`, response }]));
    for (const result of [complete, fallback.result, streamed.result]) {
      expect(result.finishReason).toBe("incomplete");
      expect(result.toolCalls).toBeUndefined();
      expect(result.text).toBe("Checking");
    }
    expect(streamed.notices.join(" ")).toMatch(/incomplete/i);
  });

  it("only recovers finalized calls when the terminal snapshot is sparse", async () => {
    const added = { type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "" } };
    const done = { type: "response.output_item.done", output_index: 0, item: call };
    const completed = await stream(sse([added, done, terminal()]));
    expect(completed.result.toolCalls).toMatchObject([{ id: call.call_id, args: { city: "Oslo" } }]);
    const pending = await stream(sse([added, terminal()]));
    expect(pending.result.finishReason).toBe("incomplete");
    expect(pending.result.toolCalls).toBeUndefined();
  });
});

describe("Savant terminal statuses", () => {
  it.each([
    { ...call, arguments: partialCall.arguments },
    { ...call, arguments: "" },
    { ...call, call_id: "" },
  ])("discards malformed function calls even if labeled completed: %j", async (item) => {
    const response = terminal(item);
    for (const payload of [sse([response]), Response.json(response.response)]) {
      const { result } = await stream(payload);
      expect(result.finishReason).toBe("incomplete");
      expect(result.toolCalls).toBeUndefined();
    }
  });

  it.each(["cancelled", "in_progress"])("does not treat status %s as complete", async (status) => {
    const { result } = await stream(Response.json({ status, output: [call] }));
    expect(result.finishReason).toBe("incomplete");
    expect(result.toolCalls).toBeUndefined();
  });

  it("detects exhaustion from usage without overriding an explicit content filter", async () => {
    const response = { status: "incomplete", max_output_tokens: 42, usage: { input_tokens: 5, output_tokens: 42 }, output: [call] };
    const capped = await stream(sse([{ type: "response.incomplete", response }]));
    expect(capped.result.finishReason).toBe("length");
    const filtered = await stream(Response.json({ ...response, incomplete_details: { reason: "content_filter" } }));
    expect(filtered.result.finishReason).toBe("incomplete");
    expect(filtered.result.toolCalls).toBeUndefined();
  });

  it("delivers a refusal as visible text once in both transports", async () => {
    const refusal = "Cannot answer.";
    const output = { type: "message", role: "assistant", content: [{ type: "refusal", refusal }] };
    const { result, tokens } = await stream(sse([
      { type: "response.refusal.delta", delta: "Cannot" },
      { type: "response.refusal.done", refusal }, terminal(output),
    ]));
    expect(tokens.join("")).toBe(refusal);
    expect(result.text).toBe(refusal);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(terminal(output).response)));
    expect((await subqProvider.complete(request, auth)).text).toBe(refusal);
  });
});

describe("Savant chat continuations", () => {
  it.each(["length", "eof"])("preserves the full sentence in a single assistant message after %s", async (cause) => {
    const { runAgentTurn } = await import("../src/agent/runner.js");
    vi.stubEnv("SUBQ_API_KEY", auth.apiKey);
    const prefix = "The first part of this response was successfully streamed. ";
    const tail = "This is the ending.";
    const end = { ...call, name: "turn_end", arguments: '{"reason":"answered"}' };
    const capped = { type: "response.incomplete", response: {
      status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [message(prefix)],
    } };
    const first = cause === "length" ? [delta(prefix), capped] : [delta(prefix)];
    const submit = vi.fn()
      .mockReturnValueOnce(sse(first))
      .mockReturnValueOnce(sse([delta(tail), terminal(message(tail), end)]));
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith("/models")) return Response.json({ data: [{ id: request.model }] });
      return submit(JSON.parse(String(init.body)));
    }));
    const displayed: string[] = [];
    const outcome = await runAgentTurn("Summarize the example in two sentences.", {
      mode: "agent", provider: "subq", model: request.model, maxSteps: 4,
      thinking: { enabled: false, effort: "none" },
      onEvent(event) {
        if (event.type === "assistant-message" && event.text) displayed.push(event.text);
      },
    });
    expect(outcome).toMatchObject({ status: "succeeded", answer: prefix + tail });
    expect(displayed).toEqual([outcome.answer]);
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit).toHaveBeenNthCalledWith(2, expect.objectContaining({
      model: request.model, max_output_tokens: 128_000, reasoning: { effort: "high" },
      input: expect.arrayContaining([expect.objectContaining({ role: "assistant", content: expect.stringContaining(prefix.trim()) })]),
    }));
  }, 15_000);
});

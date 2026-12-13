import { afterEach, describe, expect, it, vi } from "vitest";
import { appendAssistantWithTools, appendToolResult } from "../src/agent/tool-history.js";
import { withSessionAffinity } from "../src/llm/session-affinity.js";
import { subqProvider } from "../src/llm/subq.js";
import { TURN_END_CHECK_MESSAGE } from "../src/agent/turn/turn-completion.js";
import { getToolDefinitions } from "../src/tools/definitions/selection.js";
import type { ChatMessage, CompletionRequest, CompletionResult } from "../src/types.js";

const auth = { apiKey: "test-subq-first" };
const model = "subq-savant-1.4";
const endpoint = "https://api.subq.ai/v1";
const tools: NonNullable<CompletionRequest["tools"]> = ["lookup.city", "lookup.country"].map((name) => ({
  name, wireName: name.replace(".", "_"), description: `Use ${name}`, parameters: { type: "object", properties: {} },
}));
const calls = tools.map(({ wireName }, index) => ({
  type: "function_call", id: `fc_${index}`, call_id: `call_vendor_${index}`, name: wireName,
  arguments: JSON.stringify({ query: wireName }), status: "completed",
}));

function message(text: string) {
  return { type: "message", role: "assistant", content: [{ type: "output_text", text }] };
}

function response(id: string, output: unknown[], extra: Record<string, unknown> = {}) {
  return {
    id, status: "completed", output, usage: {
      input_tokens: 256, input_tokens_details: { cached_tokens: 0 },
      output_tokens: 28, output_tokens_details: { reasoning_tokens: 12 }, total_tokens: 284,
    }, ...extra,
  };
}

function sse(events: unknown[], keepOpen = false) {
  return new Response(new ReadableStream({ start(controller) {
    const frames = events.map((event) => `data: ${event === "[DONE]" ? event : JSON.stringify(event)}\n\n`).join("");
    controller.enqueue(new TextEncoder().encode(`: keepalive\n\n${frames}`));
    if (!keepOpen) controller.close();
  } }), { headers: { "content-type": "text/event-stream" } });
}

function mockResponses(...responses: Response[]) {
  const bodies: Record<string, unknown>[] = [];
  const headers: Headers[] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe(`${endpoint}/responses`);
    headers.push(new Headers(init.headers));
    bodies.push(JSON.parse(String(init.body)));
    const next = responses.shift();
    if (!next) throw new Error("Unexpected Responses call");
    return next;
  });
  vi.stubGlobal("fetch", fetch);
  return { fetch, bodies, headers };
}

function historyWithResults(original: ChatMessage[], completion: CompletionResult): ChatMessage[] {
  const messages = [...original];
  appendAssistantWithTools(messages, completion.text, completion.toolCalls ?? [], completion.reasoningBlock);
  for (const [index, call] of (completion.toolCalls ?? []).entries()) {
    appendToolResult(messages, call.id, index === 0 ? '{"city":"Oslo"}' : "Norway", call.name, true);
  }
  return messages;
}

afterEach(() => vi.unstubAllGlobals());

describe("SubQ Responses", () => {
  it("continues a text turn_end from the unwrapped answer without a tool receipt", async () => {
    const wire = mockResponses(
      Response.json(response("resp_text_end", [message('<turn_end reason="answered" answer="Oslo." />')])),
      Response.json(response("resp_followup", [message("Norway.")])),
    );
    await withSessionAffinity("subq-text-end", async () => {
      const messages: ChatMessage[] = [{ role: "user", content: "Which city?" }];
      await subqProvider.complete({ messages, tools }, auth);
      messages.push({ role: "assistant", content: "Oslo." }, { role: "user", content: "Which country?" });
      await subqProvider.complete({ messages, tools }, auth);
    });
    expect(wire.bodies[1]).toMatchObject({
      previous_response_id: "resp_text_end",
      input: [{ role: "user", content: "Which country?" }],
    });
  });

  it("retains malformed text for recovery and continues from the displayed prose on retry", async () => {
    const raw = 'Checking.\n</|SQML| name="lookup.city"><parameter name="query">example</parameter></invoke></|SQML| calls>';
    const wire = mockResponses(
      Response.json(response("resp_retry", [message(raw)])),
      Response.json(response("resp_native", [calls[0]])),
    );
    await withSessionAffinity("subq-sqml-retry", async () => {
      const messages: ChatMessage[] = [{ role: "user", content: "Which city?" }];
      const first = await subqProvider.complete({ messages, tools }, auth);
      expect(first.text).toBe(raw);
      messages.push({ role: "assistant", content: "Checking." }, { role: "user", internal: true, content: "Use the native tool." });
      const next = await subqProvider.complete({ messages, tools }, auth);
      expect(next.toolCalls).toMatchObject([{ id: "call_vendor_0", name: "lookup.city" }]);
    });
    expect(wire.bodies[1]).toMatchObject({
      previous_response_id: "resp_retry",
      input: [{ role: "user", content: "Use the native tool." }],
    });
  });

  it("reuses the response ID after hiding SQML echoed alongside a native call", async () => {
    const text = 'Checking.</|SQML| name="lookup.city"><parameter name="query">example</parameter></invoke></|SQML| calls>';
    const wire = mockResponses(
      Response.json(response("resp_echo", [message(text), calls[0]])),
      Response.json(response("resp_final", [message("Oslo.")])),
    );
    await withSessionAffinity("subq-sqml-echo", async () => {
      const original: ChatMessage[] = [{ role: "user", content: "Which city?" }];
      const result = await subqProvider.complete({ messages: original, tools }, auth);
      expect(result.text).toBe("Checking.");
      expect(result.toolCalls).toMatchObject([{ id: "call_vendor_0", name: "lookup.city" }]);
      await subqProvider.complete({ messages: historyWithResults(original, result), tools }, auth);
    });
    expect(wire.bodies[1]).toMatchObject({
      previous_response_id: "resp_echo",
      input: [{ type: "function_call_output", call_id: "call_vendor_0", output: '{"city":"Oslo"}' }],
    });
  });

  it("streams native calls and continues with only their opaque IDs and string outputs", async () => {
    const first = sse([
      { type: "response.created", response: { id: "resp_native" } },
      { type: "response.reasoning_text.delta", delta: "Checking sources" },
      { type: "response.output_item.added", output_index: 0, item: { ...calls[0], arguments: "" } },
      { type: "response.function_call_arguments.delta", item_id: "fc_0", delta: calls[0]?.arguments },
      { type: "response.completed", response: response("resp_native", [message("Checking."), ...calls]) },
    ], true);
    const second = sse([
      { type: "response.output_text.delta", delta: "Oslo, Norway." },
      { type: "response.completed", response: response("resp_final", [message("Oslo, Norway.")]) },
    ]);
    const final = Response.json(response("resp_followup", [message("Yes.")]));
    const wire = mockResponses(first, second, final);
    await withSessionAffinity("subq-native-loop", async () => {
      const original: ChatMessage[] = [{ role: "system", content: "Use facts only." }, { role: "user", content: "City and country?" }];
      const onToken = vi.fn();
      const onStreamEvent = vi.fn();
      const result = await subqProvider.stream!({ messages: original, tools, thinking: { enabled: true, effort: "max" }, onStreamEvent }, auth, onToken);
      expect(result).toMatchObject({
        provider: "subq", model, api: "responses", responseId: "resp_native", finishReason: "tool_calls",
        toolCalls: [{ id: "call_vendor_0", name: "lookup.city" }, { id: "call_vendor_1", name: "lookup.country" }],
        usage: { promptTokens: 256, completionTokens: 28, reasoningTokens: 12, cachedPromptTokens: 0 },
      });
      expect(onStreamEvent).toHaveBeenCalledWith({ type: "reasoning_delta", text: "Checking sources" });
      expect(onToken.mock.calls.flat()).toEqual(["Checking."]);
      const messages = historyWithResults(original, result);
      messages[0] = { role: "system", content: "Answer concisely." };
      const next = await subqProvider.stream!({ messages, tools }, auth, onToken);
      expect(next).toMatchObject({ text: "Oslo, Norway.", finishReason: "stop" });
      await subqProvider.complete({ messages: [...messages, { role: "assistant", content: next.text }, { role: "user", content: "Are you sure?" }] }, auth);
    });
    expect(wire.headers[0]?.get("authorization")).toBe("Bearer test-subq-first");
    expect(wire.headers[0]?.get("x-session-id")).toBeNull();
    expect(wire.bodies[0]).toMatchObject({ instructions: "Use facts only.", input: "City and country?", stream: true, reasoning: { effort: "max" } });
    for (const key of ["store", "prompt_cache_key", "include", "temperature", "top_p", "parallel_tool_calls", "max_output_tokens"]) {
      expect(wire.bodies[0]).not.toHaveProperty(key);
    }
    expect(wire.bodies[1]).toMatchObject({
      instructions: "Answer concisely.", previous_response_id: "resp_native", tools: expect.any(Array),
      input: [
        { type: "function_call_output", call_id: "call_vendor_0", output: '{"city":"Oslo"}' },
        { type: "function_call_output", call_id: "call_vendor_1", output: "Norway" },
      ],
    });
    expect(wire.bodies[2]).toMatchObject({ previous_response_id: "resp_final", input: [{ role: "user", content: "Are you sure?" }] });
  });

  it("continues an undeclared reply with only a reminder, then sends only the declaration receipt and next user input", async () => {
    const definitions = getToolDefinitions({ names: ["turn.end", "fs.read"] });
    const call = { type: "function_call", id: "fc_end", call_id: "call_end", name: "turn_end", arguments: '{"reason":"answered"}', status: "completed" };
    const wire = mockResponses(
      Response.json(response("resp_prose", [message("Progress.")])),
      Response.json(response("resp_end", [message("Verified."), call])),
      Response.json(response("resp_next", [message("Okay."), { ...call, call_id: "next_end" }])),
    );
    const messages: ChatMessage[] = [{ role: "system", content: "Stable instructions." }, { role: "user", content: "Check the document." }];
    const next = { role: "user", content: "And the appendix?" } as const;
    await withSessionAffinity("subq-turn-end-cache", async () => {
      const prose = await subqProvider.complete({ messages, tools: definitions }, auth);
      messages.push({ role: "assistant", content: prose.text }, { role: "user", internal: true, content: TURN_END_CHECK_MESSAGE });
      const end = await subqProvider.complete({ messages, tools: definitions }, auth);
      expect(end).toMatchObject({ text: "Verified.", toolCalls: [{ id: "call_end", name: "turn.end", args: { reason: "answered" } }] });
      appendAssistantWithTools(messages, end.text, end.toolCalls!);
      appendToolResult(messages, "call_end", "Turn end declared: answered.", "turn.end", true);
      messages.push(next);
      await subqProvider.complete({ messages, tools: definitions }, auth);
    });
    expect(wire.bodies).toHaveLength(3);
    expect(new Set(wire.bodies.map(({ instructions, tools }) => JSON.stringify([instructions, tools]))).size).toBe(1);
    expect(wire.bodies[1]).toMatchObject({ previous_response_id: "resp_prose", input: [{ type: "message", role: "user", content: TURN_END_CHECK_MESSAGE }] });
    expect(wire.bodies[2]).toMatchObject({ previous_response_id: "resp_end", input: [
      { type: "function_call_output", call_id: "call_end", output: "Turn end declared: answered." }, { type: "message", ...next },
    ] });
  });

  it("keeps durable instructions, tools and replay input stable when request context changes", async () => {
    const wire = mockResponses(
      Response.json(response("resp_prefix", [message("First answer")])),
      Response.json(response("resp_extended", [message("Second answer")])),
    );
    const initial: ChatMessage[] = [
      { role: "system", content: "Use facts only." },
      { role: "system", content: "Keep the answer short." },
      { role: "user", content: "First question" },
      { role: "system", content: "REQUEST CONTEXT\nRound one" },
      { role: "system", content: "PROJECT INSTRUCTIONS\nUse metric units." },
    ];
    await subqProvider.complete({ messages: initial, tools }, auth);
    await subqProvider.complete({ messages: [
      ...initial,
      { role: "assistant", content: "First answer" },
      { role: "user", content: "Second question" },
      { role: "system", content: "REQUEST CONTEXT\nRound two" },
    ], tools }, auth);
    const [first, extended] = wire.bodies;
    const instructions = "Use facts only.\n\nKeep the answer short.";
    const prefix = initial.slice(2).map(({ role, content }) => ({ type: "message", role, content }));
    expect(first).toMatchObject({ instructions, input: prefix });
    expect(extended).toMatchObject({ instructions, tools: first?.tools });
    expect(extended).not.toHaveProperty("previous_response_id");
    expect(extended?.input).toEqual([
      ...prefix,
      { type: "message", role: "assistant", content: "First answer" },
      { type: "message", role: "user", content: "Second question" },
      { type: "message", role: "system", content: "REQUEST CONTEXT\nRound two" },
    ]);
  });

  it("keeps late system context in the native suffix without interrupting tool results", async () => {
    const wire = mockResponses(
      Response.json(response("resp_context_tools", calls)),
      Response.json(response("resp_context_answer", [message("Done.")], {
        usage: { input_tokens: 2048, input_tokens_details: { cached_tokens: 1536 }, output_tokens: 8 },
      })),
      Response.json(response("resp_context_followup", [message("Okay.")])),
    );
    const messages: ChatMessage[] = [
      { role: "system", content: "Use facts only." },
      { role: "user", content: "City and country?" },
      { role: "system", content: "REQUEST CONTEXT\nBefore the calls" },
    ];
    const nextContext: ChatMessage = { role: "system", content: "SESSION STATE\nRound two" };
    const lastContext: ChatMessage = { role: "system", content: "REQUEST CONTEXT\nAfter the results" };
    await withSessionAffinity("subq-context-tools", async () => {
      const start = await subqProvider.complete({ messages, tools }, auth);
      const history = historyWithResults(messages, start);
      history.splice(history.length - 1, 0, nextContext);
      history.push(lastContext);
      const next = await subqProvider.complete({ messages: history, tools }, auth);
      expect(next.usage).toMatchObject({ promptTokens: 2048, cachedPromptTokens: 1536 });
      await subqProvider.complete({ messages: [
        ...history, { role: "assistant", content: next.text }, { role: "user", content: "Thanks" },
      ], tools }, auth);
    });
    expect(wire.bodies[1]).toMatchObject({
      previous_response_id: "resp_context_tools",
      instructions: "Use facts only.",
      input: [
        { type: "function_call_output", call_id: "call_vendor_0", output: '{"city":"Oslo"}' },
        { type: "function_call_output", call_id: "call_vendor_1", output: "Norway" },
        { type: "message", role: "system", content: nextContext.content },
        { type: "message", role: "system", content: lastContext.content },
      ],
    });
    expect(wire.bodies[2]).toMatchObject({
      previous_response_id: "resp_context_answer",
      instructions: "Use facts only.",
      input: [{ type: "message", role: "user", content: "Thanks" }],
    });
  });

  it.each(["edited", "removed"] as const)("does not reuse a parent with %s system history", async (change) => {
    const wire = mockResponses(
      Response.json(response("resp_context_parent", [message("First answer")])),
      Response.json(response("resp_context_branch", [message("Next answer")])),
    );
    const initial: ChatMessage[] = [
      { role: "system", content: "Use facts only." },
      { role: "user", content: "First question" },
      { role: "system", content: "PROJECT INSTRUCTIONS\nUse metric units." },
    ];
    await withSessionAffinity(`subq-context-${change}`, async () => {
      const first = await subqProvider.complete({ messages: initial }, auth);
      const history = initial.slice(0, -1);
      if (change === "edited") history.push({ role: "system", content: "PROJECT INSTRUCTIONS\nUse imperial units." });
      history.push({ role: "assistant", content: first.text }, { role: "user", content: "Next question" });
      await subqProvider.complete({ messages: history }, auth);
      expect(wire.bodies[1]).not.toHaveProperty("previous_response_id");
      expect(wire.bodies[1]?.input).toEqual(history.slice(1).map(({ role, content }) => ({ type: "message", role, content })));
    });
  });

  it("does not send a native suffix when tool results are missing, duplicated or interrupted by a user turn", async () => {
    const wire = mockResponses(
      Response.json(response("resp_invalid_results_parent", calls)),
      ...["missing", "duplicate", "interrupted"].map((name) => Response.json(response(`resp_results_${name}`, [message("Okay.")]))),
    );
    const original: ChatMessage[] = [{ role: "user", content: "Test tools" }];
    const context: ChatMessage = { role: "system", content: "REQUEST CONTEXT\nUpdated context" };
    await withSessionAffinity("subq-invalid-results", async () => {
      const start = await subqProvider.complete({ messages: original, tools }, auth);
      const history = historyWithResults(original, start);
      const [first, second] = history.splice(-2);
      const interruption: ChatMessage = { role: "user", content: "Stop those lookups." };
      for (const suffix of [[first!], [first!, context, first!], [first!, interruption, context, second!]]) {
        await subqProvider.complete({ messages: [...history, ...suffix], tools }, auth);
      }
    });
    for (const body of wire.bodies.slice(1)) {
      expect(body).not.toHaveProperty("previous_response_id");
      expect(body.input).not.toContainEqual(expect.objectContaining({ type: "function_call_output" }));
    }
  });

  it("replays portable history only after an HTTP response_not_found, not for unrelated errors", async () => {
    const missing = () => Response.json({ error: { code: "response_not_found", message: "Response was not stored" } }, { status: 404 });
    const unrelated = Response.json({ error: { code: "model_not_found", message: "Unknown model" } }, { status: 404 });
    const wire = mockResponses(Response.json(response("resp_missing", calls)), missing(), Response.json(response("resp_replayed", [message("Done")])), unrelated);
    const context: ChatMessage = { role: "system", content: "REQUEST CONTEXT\nBefore the calls" };
    const update: ChatMessage = { role: "system", content: "REQUEST CONTEXT\nAfter the calls" };
    await withSessionAffinity("subq-stale", async () => {
      const original: ChatMessage[] = [{ role: "user", content: "Test tools" }, context];
      const start = await subqProvider.complete({ messages: original, tools }, auth);
      const messages = [...historyWithResults(original, start), update];
      expect(await subqProvider.complete({ messages, tools }, auth)).toMatchObject({ text: "Done" });
      await expect(subqProvider.complete({ messages, tools }, auth)).rejects.toMatchObject({ status: 404 });
    });
    expect(wire.bodies[1]).toMatchObject({ previous_response_id: "resp_missing" });
    expect(wire.bodies[2]).not.toHaveProperty("previous_response_id");
    expect(wire.bodies[2]?.input).toMatchObject([
      { role: "user", content: "Test tools" },
      context,
      { role: "assistant", content: expect.stringContaining("[Tool call: lookup.city · call_vendor_0]") },
      { role: "user", content: expect.stringContaining('{"city":"Oslo"}') },
      { role: "user", content: expect.stringContaining("Norway") },
      update,
    ]);
    expect(wire.bodies[3]).not.toHaveProperty("previous_response_id");
  });

  it("never reuses a response ID after a credential, session, model or transcript change", async () => {
    const first = Response.json(response("resp_private", calls));
    const wire = mockResponses(first, ...Array.from({ length: 4 }, (_, i) => Response.json(response(`resp_new_${i}`, [message("Okay")] ))));
    const original: ChatMessage[] = [{ role: "user", content: "Original conversation" }];
    const start = await withSessionAffinity("subq-isolation", () => subqProvider.complete({ messages: original, tools }, auth));
    const messages = historyWithResults(original, start);
    await withSessionAffinity("subq-isolation", async () => {
      await subqProvider.complete({ messages, tools }, { apiKey: "test-subq-second" });
      await subqProvider.complete({ messages, model: "subq-savant-latest", tools }, auth);
      await subqProvider.complete({ messages: [{ role: "user", content: "Compacted conversation" }, ...messages.slice(1)], tools }, auth);
    });
    await withSessionAffinity("subq-other-session", () => subqProvider.complete({ messages, tools }, auth));
    for (const body of wire.bodies.slice(1)) {
      expect(body).not.toHaveProperty("previous_response_id");
      expect(body.input).not.toContainEqual(expect.objectContaining({ type: "function_call_output" }));
    }
  });

  it("recognizes completed-at-cap, errors, and streams without a completed event", async () => {
    const capped = response("resp_cap", calls, { max_output_tokens: 28 });
    mockResponses(
      sse([{ type: "response.completed", response: capped }]),
      Response.json(capped),
      sse([{ type: "response.failed", response: { error: { code: "insufficient_credits", message: "Add credits" } } }]),
      sse([{ type: "response.output_text.delta", delta: "partial" }, "[DONE]"]),
    );
    const request: CompletionRequest = { messages: [{ role: "user", content: "Hi" }], tools, maxTokens: 28 };
    for (const cappedResult of [await subqProvider.stream!(request, auth, () => {}), await subqProvider.complete(request, auth)]) {
      expect(cappedResult).toMatchObject({ finishReason: "length" });
      expect(cappedResult.toolCalls).toBeUndefined();
    }
    await expect(subqProvider.stream!(request, auth, () => {})).rejects.toMatchObject({ status: 402 });
    await expect(subqProvider.stream!(request, auth, () => {})).rejects.toThrow("without terminal proof");
  });

  it("uploads images once per credential and replaces a deleted file ID", async () => {
    const inputs: unknown[] = [];
    const uploads: Array<{ auth: string | null; name: string; purpose: unknown }> = [];
    let rejectFile = false;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      if (url === `${endpoint}/files`) {
        const form = init.body as FormData;
        uploads.push({ auth: new Headers(init.headers).get("authorization"), name: (form.get("file") as File).name, purpose: form.get("purpose") });
        return Response.json({ id: `file_${uploads.length}`, status: "processed" });
      }
      expect(url).toBe(`${endpoint}/responses`);
      inputs.push(JSON.parse(String(init.body)).input);
      if (rejectFile) {
        rejectFile = false;
        return Response.json({ error: { code: "file_not_found" } }, { status: 404 });
      }
      return Response.json(response("resp_attachment", [message("Looks good")]));
    }));
    const request: CompletionRequest = {
      messages: [{ role: "user", content: "Describe", images: [{ mediaType: "image/png", path: "/tmp/example.png", dataBase64: "AQID" }] }],
    };
    await subqProvider.complete(request, auth);
    await subqProvider.complete(request, auth);
    rejectFile = true;
    await subqProvider.complete(request, auth);
    await subqProvider.complete(request, { apiKey: "another-key" });
    expect(uploads.map((upload) => upload.auth)).toEqual(["Bearer test-subq-first", "Bearer test-subq-first", "Bearer another-key"]);
    expect(uploads[0]).toMatchObject({ name: "example.png", purpose: "assistants" });
    for (const [index, file] of ["file_1", "file_1", "file_1", "file_2", "file_3"].entries()) {
      expect(inputs[index]).toEqual([{ type: "message", role: "user", content: [{ type: "input_text", text: "Describe" }, { type: "input_image", file_id: file }] }]);
    }
  });

  it("waits for document processing before submitting a file reference", async () => {
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (url === `${endpoint}/files`) {
        const form = init.body as FormData;
        expect(form.get("file")).toMatchObject({ name: "sample.pdf", type: "application/pdf" });
        return Response.json({ id: "file_pdf", status: "uploaded" });
      }
      if (url === `${endpoint}/files/file_pdf`) return Response.json({ id: "file_pdf", status: "processed" });
      expect(url).toBe(`${endpoint}/responses`);
      expect(JSON.parse(String(init.body)).input).toEqual([{ type: "message", role: "user", content: [
        { type: "input_text", text: "Read the document" }, { type: "input_file", file_id: "file_pdf" },
      ] }]);
      return Response.json(response("resp_pdf", [message("Read.")]));
    });
    vi.stubGlobal("fetch", fetch);
    const request: CompletionRequest = {
      messages: [{ role: "user", content: "Read the document", images: [{ mediaType: "application/pdf", path: "sample.pdf", dataBase64: "JVBERi0xLjc=" }] }],
    };
    await expect(subqProvider.complete(request, auth)).resolves.toMatchObject({ text: "Read." });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([`${endpoint}/files`, `${endpoint}/files/file_pdf`, `${endpoint}/responses`]);
  });
});

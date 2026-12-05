import { afterEach, expect, it, vi } from "vitest";
import type { CompletionRequest, ProviderStreamEvent } from "../../src/types.js";
import { freeProvider } from "../../src/llm/free.js";
import { classifyPrefixAffinity, fingerprintFinalRequest } from "../../src/llm/request-fingerprint.js";
import { tryStreamOnce } from "../../src/llm/routing/attempt-stream.js";
import { withSessionAffinity } from "../../src/llm/session-affinity.js";
import { getToolDefinitions } from "../../src/tools/definitions.js";

const savant = "subq-savant-1.4-free";
const chatUrl = "https://opencode.ai/inference/v1/chat/completions";
const responsesUrl = "https://opencode.ai/inference/openai/v1/responses";
const question = "When is the CCRUM Clerk exam?";
const answer = "The exam date has not been published in the notice.";
const tools = getToolDefinitions({ names: ["web.search", "web.fetch"] });

function streamFrames(...frames: unknown[]): Response {
  return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

function translatedSearchError(): Response {
  return streamFrames(
    { choices: [{ delta: { tool_calls: [{ index: 0, id: "partial", type: "function", function: { name: "webfetch", arguments: "" } }] } }] },
    { error: { message: "Upstream request failed: Unsupported Responses output item: web_search_call", type: "server_error", param: null, code: "upstream_error" } },
  );
}

function searchCompletion(): Response {
  const item = { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: question } };
  const message = { type: "message", role: "assistant", content: [{ type: "output_text", text: answer }] };
  return streamFrames(
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } },
    { type: "response.web_search_call.searching", output_index: 0, item_id: item.id },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.output_text.delta", output_index: 1, delta: answer },
    { type: "response.completed", response: { status: "completed", output: [item, message], usage: { input_tokens: 120, output_tokens: 12, input_tokens_details: { cached_tokens: 64 } } } },
  );
}

function examRequest(model: string): CompletionRequest {
  return {
    model,
    messages: [{ role: "system", content: "Stable clai rules." }, { role: "user", content: question }],
    tools,
  };
}

afterEach(() => vi.unstubAllGlobals());

it.each([savant, `free-1/${savant}`])("streams hosted web search for %s without opening local tool cards", async (model) => {
  const fetchMock = vi.fn(async (url: string) => {
    if (url === chatUrl) return translatedSearchError();
    expect(url).toBe(responsesUrl);
    return searchCompletion();
  });
  vi.stubGlobal("fetch", fetchMock);
  const events: ProviderStreamEvent[] = [];
  const onToken = vi.fn();
  const request = { ...examRequest(model), onStreamEvent: (event: ProviderStreamEvent) => events.push(event) };
  const result = await tryStreamOnce(freeProvider, "free", request, model, {}, onToken, undefined, "initial", true);
  expect(result).toMatchObject({ provider: "free", model, api: "responses", text: answer, usage: { cachedPromptTokens: 64 } });
  expect(result.toolCalls).toBeUndefined();
  expect(onToken.mock.calls.flat().join("")).toBe(answer);
  expect(events.map(({ type }) => type)).toEqual(["answer_delta", "usage_observed", "provider_terminal"]);
  expect(fetchMock.mock.calls).toHaveLength(1);
});

const searchArgs = { query: question };
const searchCallId = "opaque:clai-search-1";
const searchOutput = "The official notice does not mention a date.";

function clientToolCompletion(): Response {
  const item = {
    type: "function_call", id: "fc_1", call_id: searchCallId, name: "web_search",
    arguments: JSON.stringify(searchArgs), status: "completed",
  };
  return streamFrames(
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", arguments: "" } },
    { type: "response.function_call_arguments.delta", item_id: item.id, delta: item.arguments },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { status: "completed", output: [item] } },
  );
}

function mockSavant(...responses: Response[]) {
  const fetchMock = vi.fn(async (url: string, _init: RequestInit) => {
    expect(url).toBe(responsesUrl);
    return responses.shift()!;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

it("returns real tool calls and keeps the wire prefix stable from call to tool results", async () => {
  const fetchMock = mockSavant(clientToolCompletion(), searchCompletion());
  const model = `free-1/${savant}`;
  const request = examRequest(model);
  request.messages.push({ role: "system", content: "REQUEST CONTEXT\nInitial editor state." });
  const original = structuredClone(request);
  const onToolCallDelta = vi.fn();
  const affinity = "savant-regression-session";
  await withSessionAffinity(affinity, async () => {
    const result = await freeProvider.stream({ ...request, onToolCallDelta }, {}, () => undefined);
    expect(result.toolCalls).toMatchObject([{ id: searchCallId, name: "web.search", args: searchArgs }]);
    expect(onToolCallDelta).toHaveBeenCalledWith(expect.objectContaining({ id: searchCallId, name: "web.search" }));
    const followUp: CompletionRequest = {
      ...request,
      tools: [...tools].reverse(),
      messages: [
        ...request.messages,
        { role: "assistant", content: result.text, toolCalls: result.toolCalls },
        { role: "tool", name: "web.search", toolCallId: searchCallId, content: searchOutput },
        { role: "system", content: "REQUEST CONTEXT\nUpdated editor state." },
      ],
    };
    const saved = structuredClone(followUp);
    await expect(freeProvider.complete(followUp, {})).resolves.toMatchObject({ api: "responses", text: answer });
    expect(followUp).toEqual(saved);
  });
  expect(request).toEqual(original);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  const [, first] = fetchMock.mock.calls[0]!;
  const [, second] = fetchMock.mock.calls[1]!;
  const firstWire = JSON.parse(String(first.body));
  const secondWire = JSON.parse(String(second.body));
  const route = { provider: "free" as const, model };
  expect(classifyPrefixAffinity(fingerprintFinalRequest(route, first.body), fingerprintFinalRequest(route, second.body))).toBe("exact_append_eligible");
  const headers = new Headers(second.headers);
  expect(Object.fromEntries(headers)).toEqual(Object.fromEntries(new Headers(first.headers)));
  expect(headers.get("x-clai-session")).toBe(affinity);
  expect(headers.get("x-session-affinity")).toBe(headers.get("x-opencode-session"));
  expect(firstWire.instructions).toContain("Stable clai rules.");
  expect(firstWire.instructions).not.toContain("REQUEST CONTEXT");
  expect(firstWire.input.at(-1)).toMatchObject({ role: "user", content: [{ type: "input_text", text: "[SYSTEM]\nREQUEST CONTEXT\nInitial editor state." }] });
  expect(secondWire.tools).toContainEqual(expect.objectContaining({ type: "function", name: "web_search" }));
  expect(secondWire.input.slice(firstWire.input.length)).toMatchObject([
    { type: "message", role: "assistant", content: `[Tool call: web.search · ${searchCallId}]\n${JSON.stringify(searchArgs)}` },
    { type: "message", role: "user", content: [{ type: "input_text", text: `[Tool result: web.search · ${searchCallId}]\n${searchOutput}` }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "[SYSTEM]\nREQUEST CONTEXT\nUpdated editor state." }] },
  ]);
  expect(secondWire).not.toHaveProperty("previous_response_id");
});

it.each(["low", "high", "max"] as const)("preserves Savant’s documented %s effort on Responses", async (effort) => {
  const fetchMock = mockSavant(searchCompletion());
  await freeProvider.complete({ ...examRequest(savant), temperature: 0.2, thinking: { enabled: true, effort } }, {});
  const [, init] = fetchMock.mock.calls[0]!;
  const body = JSON.parse(String(init.body));
  expect(body).toMatchObject({ reasoning: { effort }, stream: true, store: false });
  expect(body).not.toHaveProperty("temperature");
});

it("does not expose or return local tools when they are disabled", async () => {
  const fetchMock = mockSavant(clientToolCompletion());
  const onToolCallDelta = vi.fn();
  const request = { ...examRequest(savant), toolChoice: "none" as const, onToolCallDelta };
  const result = await freeProvider.stream(request, { apiKey: "configured-test-key" }, () => undefined);
  expect(result.toolCalls).toBeUndefined();
  expect(onToolCallDelta).not.toHaveBeenCalled();
  const [, init] = fetchMock.mock.calls[0]!;
  expect(new Headers(init.headers).get("authorization")).toBe("Bearer public");
  const body = JSON.parse(String(init.body));
  expect(body).not.toHaveProperty("tools");
  expect(body).not.toHaveProperty("tool_choice");
});

it("does not return to the broken Chat Completions route on a Responses rate limit", async () => {
  const fetchMock = mockSavant(Response.json({ error: { type: "FreeUsageLimitError", message: "Free usage limit reached" } }, {
    status: 429, headers: { "retry-after": "60" },
  }));
  await expect(freeProvider.complete(examRequest(savant), {})).rejects.toMatchObject({ status: 429, retryAfterSeconds: 60 });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

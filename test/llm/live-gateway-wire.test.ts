import { afterEach, describe, expect, it, vi } from "vitest";
import { clearModelCatalogFacts } from "../../src/llm/capabilities.js";
import { unrecordedTransportStorage } from "../../src/llm/generation-context.js";
import { CATALOG_DEFAULT, gateways } from "../../src/llm/gateways/registry.js";
import { invalidateModelLists } from "../../src/llm/model-list-cache.js";
import { normalizeProvider } from "../../src/llm/provider.js";
import { getProvider } from "../../src/llm/routing/provider-selection.js";
import { streamWithProvider } from "../../src/llm/router.js";
import { resetEffortPreflightForTesting } from "../../src/llm/wire/effort-preflight.js";
import { withSessionAffinity } from "../../src/llm/session-affinity.js";
import { ANSWER_TEXT, CACHED_PROMPT_TOKENS, META_ENCRYPTED_REASONING, REASONING_TEXT } from "../conformance/wire-fixtures.js";
import { captureWire, published } from "./catalog-wire-fixtures.js";
import { auth, request } from "./opencode-go-fixtures.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  invalidateModelLists();
  clearModelCatalogFacts();
  resetEffortPreflightForTesting();
});

describe("live wire selection and controls", () => {
  it("keeps Fireworks/Nexus discoverable without hijacking saved Fireworks sessions", () => {
    for (const alias of ["Fireworks/Nexus", "nexus", "fireworks-nexus"]) {
      expect(normalizeProvider(alias)).toBe("fireworks-nexus");
    }
    expect(getProvider("fireworks-nexus")).toMatchObject({ displayName: "Fireworks/Nexus", defaultModel: "auto" });
    expect(normalizeProvider("fw")).toBe("fireworks");
    expect(normalizeProvider("fireworks")).toBe("fireworks");
    expect(getProvider("fireworks").defaultModel).not.toBe("auto");
  });

  it.each([
    ["routerplus", "/responses"],
    ["commandcode", "/messages"],
    ["opendesign", "/messages"],
    ["tarka", "/responses"],
    ["openkodo", "/chat/completions"],
  ] as const)("streams %s from its advertised %s endpoint with real limits and effort", async (id, endpoint) => {
    const calls = captureWire(endpoint);
    const reasoning: string[] = [];
    const answer: string[] = [];
    const result = await getProvider(id).stream!(request(CATALOG_DEFAULT, {
      maxTokens: 12345,
      onStreamEvent: (event) => { if (event.type === "reasoning_delta") reasoning.push(event.text); },
    }), auth, (token) => answer.push(token));
    expect(result.text).toBe(ANSWER_TEXT);
    expect(answer.join("")).toBe(ANSWER_TEXT);
    expect(reasoning.join("")).toContain(REASONING_TEXT);
    expect(calls).toHaveLength(1);
    const { url, headers, body } = calls[0]!;
    expect(url).toBe(gateways[id].baseUrl + endpoint);
    expect(headers.authorization).toBe(`Bearer ${auth.apiKey}`);
    expect(body).toMatchObject({ model: published.id, stream: true, tools: [expect.anything()] });
    expect(JSON.stringify(body)).toContain("iVBORw0KGgo=");
    if (endpoint === "/chat/completions") {
      expect(body).toMatchObject({ reasoning_effort: "high", max_tokens: published.max_output_tokens });
    } else if (endpoint === "/responses") {
      expect(body).toMatchObject({ store: false, reasoning: { effort: "high" }, max_output_tokens: published.max_output_tokens });
      expect(JSON.stringify(result.reasoningArtifacts)).toContain(META_ENCRYPTED_REASONING);
      if (id === "tarka") {
        expect(body).not.toHaveProperty("include");
        expect(body).not.toHaveProperty("prompt_cache_key");
      } else {
        expect(body.include).toEqual(["reasoning.encrypted_content"]);
        expect(body.prompt_cache_key).toBeTruthy();
      }
    } else {
      expect(body).toMatchObject({ thinking: { type: "adaptive" }, output_config: { effort: "high" }, max_tokens: published.max_output_tokens });
      const count = JSON.stringify(body).match(/"cache_control"/g)?.length ?? 0;
      expect(count).toBeGreaterThan(0);
      expect(count).toBeLessThanOrEqual(4);
    }
  });

  it("streams Fireworks/Nexus with tools, images and the probed effort from a catalog without effort metadata", async () => {
    vi.stubEnv(gateways["fireworks-nexus"].envVar, auth.apiKey);
    const calls = captureWire("/chat/completions", {
      id: "accounts/fireworks/models/live-agent", context_length: 69001, use_cases: ["coding"],
      input_modalities: ["text", "image"], output_modalities: ["text"],
    });
    const answer: string[] = [];
    const turn = request("live-agent", { purpose: "turn", thinking: { enabled: true, effort: "max" } });
    const result = await streamWithProvider({ ...turn, provider: "fireworks-nexus" }, (token) => answer.push(token), () => {});
    expect(result.text).toBe(ANSWER_TEXT);
    expect(answer.join("")).toBe(ANSWER_TEXT);
    expect(calls.map(({ body }) => [body.reasoning_effort, body.stream])).toEqual([["max", false], ["max", true]]);
    const { url, headers, body } = calls[1]!;
    expect(url).toBe(`${gateways["fireworks-nexus"].baseUrl}/chat/completions`);
    expect(body).toMatchObject({ model: "live-agent", tools: [expect.anything()] });
    expect(JSON.stringify(body)).toContain("iVBORw0KGgo=");
    expect(body.prompt_cache_key).toBeTruthy();
    expect(headers["x-session-affinity"]).toBe(body.prompt_cache_key);
    expect(body.prompt_cache_isolation_key).toBe(headers["x-prompt-cache-isolation-key"]);
  });

  it.each(["/responses", "/chat/completions", "/messages"])("does not impose controls on %s without a published scale", async (endpoint) => {
    const calls = captureWire(endpoint, { ...published, reasoning_efforts: [], supports_tools: false });
    await getProvider("commandcode").complete(request(published.id), auth);
    const body = calls[0]!.body;
    for (const key of ["tools", "tool_choice", "reasoning_effort", "output_config", "thinking", "reasoning.effort"]) {
      expect(body).not.toHaveProperty(key);
    }
  });

  it("binds Command Code requests to a stable opaque conversation, isolating probes and auxiliary tasks", async () => {
    const calls = captureWire("/messages", published, "usage");
    const send = (session: string, auxiliary = false) => withSessionAffinity(session, () =>
      getProvider("commandcode").complete(request(published.id, auxiliary ? { purpose: "auxiliary" } : {}), auth),
    );
    const result = await send("session-one");
    expect(result.usage?.cachedPromptTokens).toBe(CACHED_PROMPT_TOKENS);
    await send("session-one");
    await send("session-two");
    await send("session-one", true);
    await unrecordedTransportStorage.run({}, () => send("session-one"));
    const ids = calls.map(({ headers }) => headers["commandcode-session-id"]);
    expect(ids[0]).toBeTruthy();
    expect(ids[0]).not.toContain("session-one");
    expect(ids[0]).toBe(ids[1]);
    expect(new Set(ids).size).toBe(4);
  });
});

it("replays encrypted reasoning in Responses while retaining read and write accounting", async () => {
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    if (input.endsWith("/models")) return Response.json({ data: [{ ...published, supported_endpoints: ["/responses"] }] });
    requests.push(String(init.body));
    return Response.json({
      id: "resp_1", status: "completed",
      output: [
        { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque-reasoning" },
        { type: "function_call", id: "fc_1", call_id: "call_1", name: "shell_exec", arguments: '{"command":"ls"}' },
      ],
      usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 780, cache_write_tokens: 100 }, output_tokens: 32 },
    });
  });
  const provider = getProvider("routerplus");
  const first = request(published.id);
  const result = await provider.complete(first, auth);
  expect(result.usage).toMatchObject({ cachedPromptTokens: 780, cacheCreationTokens: 100 });
  expect(result.toolCalls).toMatchObject([{ id: "call_1", name: "shell.exec" }]);
  await provider.complete({
    ...first,
    messages: [
      ...first.messages,
      { role: "assistant", content: "", toolCalls: result.toolCalls, responsesReplay: result.responsesReplay, reasoningArtifacts: result.reasoningArtifacts },
      { role: "tool", toolCallId: "call_1", name: "shell.exec", content: "ok" },
    ],
  }, auth);
  expect(requests[1]).toContain('"encrypted_content":"opaque-reasoning"');
  expect(requests[1]).toContain('"call_id":"call_1"');
});

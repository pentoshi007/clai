import { afterEach, describe, expect, it, vi } from "vitest";
import { IDENTITIES } from "../../src/identity.js";
import { clearModelCatalogFacts, resetReasoningKnowledge } from "../../src/llm/capabilities.js";
import { opencodeGoProvider } from "../../src/llm/opencode-go.js";
import { opencodeGoSessionId, resetOpenCodeGoCatalogForTesting } from "../../src/llm/opencode-go-catalog.js";
import { withUnrecordedTransport } from "../../src/llm/operation-usage.js";
import { withSessionAffinity } from "../../src/llm/session-affinity.js";
import type { ChatMessage } from "../../src/types.js";
import { auth, installFetch, request, streamFor } from "./opencode-go-fixtures.js";

afterEach(() => {
  vi.unstubAllGlobals();
  resetOpenCodeGoCatalogForTesting();
  clearModelCatalogFacts();
  resetReasoningKnowledge();
});

function stream(model: string, messages: ChatMessage[]) {
  return opencodeGoProvider.withModelMetadata!(model, auth, undefined, () =>
    opencodeGoProvider.stream!(request(model, { messages }), auth, () => {}),
  );
}

const models = ["glm-5.4", "gpt-6-luna", "subq-savant-1.4", "claude-haiku-5-5", "gemini-4-argon"];
const parent = "cache-parent";
const scopes = [parent, `${parent}:subagent:one`, `${parent}:subagent:two`, `${parent}:auxiliary`];

describe.each(IDENTITIES)("OpenCode Go %s cache continuity", (identity) => {
  it.each(models)("keeps %s routing and history independent across interleaved agents", async (model) => {
    const calls = installFetch((url) => streamFor(url));
    const messages: ChatMessage[] = [
      { role: "system", content: `Stable ${identity} instructions` },
      { role: "user", content: "Same assignment" },
    ];
    const send = (scope: string, followUp: boolean) => withSessionAffinity(scope, () => stream(model, followUp
      ? [...messages, { role: "system", content: "REQUEST CONTEXT\nNew plan revision" }]
      : messages), identity);
    await Promise.all(scopes.map((scope) => send(scope, false)));
    await Promise.all([...scopes].reverse().map((scope) => send(scope, true)));
    const keys = new Set<string>();
    for (const scope of scopes) {
      const session = withSessionAffinity(scope, () => opencodeGoSessionId(), identity);
      const matching = calls.filter((call) => call.headers["x-opencode-session"] === session);
      expect(matching).toHaveLength(2);
      const before = matching[0]!.body;
      const after = matching[1]!.body;
      expect(before.tools).toBeDefined();
      expect(after.tools).toEqual(before.tools);
      expect(after.instructions).toEqual(before.instructions);
      expect(after.system).toEqual(before.system);
      expect(after.systemInstruction).toEqual(before.systemInstruction);
      expect(matching[0]!.headers["x-clai-session"]).toBeUndefined();
      if (model === "gemini-4-argon") {
        const initial = { text: messages[1]!.content };
        const revision = { text: "[SYSTEM]\nREQUEST CONTEXT\nNew plan revision" };
        expect(before.contents).toEqual([{ role: "user", parts: [initial] }]);
        expect(after.contents).toEqual([{ role: "user", parts: [initial, revision] }]);
        continue;
      }
      const oldItems = before.input ?? before.messages;
      const newItems = after.input ?? after.messages;
      if (!Array.isArray(oldItems) || !Array.isArray(newItems)) throw new Error("Missing request history");
      expect(oldItems.length).toBeGreaterThan(0);
      expect(newItems.slice(0, oldItems.length)).toEqual(oldItems);
      const updates = newItems.slice(oldItems.length);
      expect(JSON.stringify(updates)).toContain("New plan revision");
      if (model === "subq-savant-1.4") {
        expect(before.instructions).toBe(messages[0]!.content);
        expect(updates).toMatchObject([{ role: "user", content: [{ text: "[SYSTEM]\nREQUEST CONTEXT\nNew plan revision" }] }]);
      }
      if (model === "gpt-6-luna") expect(updates).toMatchObject([{ role: "developer" }]);
      if (before.input) {
        expect(typeof before.prompt_cache_key).toBe("string");
        expect(after.prompt_cache_key).toBe(before.prompt_cache_key);
        keys.add(String(before.prompt_cache_key));
      }
    }
    expect(new Set(calls.map((call) => call.headers["x-opencode-session"])).size).toBe(scopes.length);
    if (model === "gpt-6-luna" || model === "subq-savant-1.4") expect(keys.size).toBe(scopes.length);
  });

  it("keeps unrelated effort probes off the active header and Responses key", async () => {
    const calls = installFetch((url) => streamFor(url));
    const send = (content: string) => stream("gpt-6-luna", [{ role: "user", content }]);
    await withSessionAffinity(parent, async () => {
      await send("work");
      await withUnrecordedTransport(() => send("probe"));
      await send("work");
    }, identity);
    const sessions = calls.map((call) => call.headers["x-opencode-session"]);
    const keys = calls.map((call) => call.body.prompt_cache_key);
    for (const [before, probe, after] of [sessions, keys]) {
      expect(before).toBeDefined();
      expect(probe).toBeDefined();
      expect(before).toBe(after);
      expect(probe).not.toBe(before);
    }
  });
});

describe("OpenCode Go usage frames", () => {
  it.each([undefined, 0, 90])("keeps earlier counters and honors the final cache read (%s)", async (cached) => {
    const frames = [
      { choices: [{ delta: { content: "ok" }, usage: { prompt_tokens: 100, prompt_cache_hit_tokens: 80 } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
      { choices: [], usage: { completion_tokens: 5, prompt_cache_hit_tokens: cached } },
    ];
    const body = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n";
    installFetch(() => new Response(body, { headers: { "content-type": "text/event-stream" } }));
    const result = await stream("glm-5.4", [{ role: "user", content: "test" }]);
    expect(result.usage).toMatchObject({ promptTokens: 100, completionTokens: 5, totalTokens: 105, cachedPromptTokens: cached ?? 80 });
  });

  it("accepts choice-level usage without double counting authoritative top-level usage", async () => {
    const model = "glm-5.4";
    const usage = { prompt_tokens: 100, completion_tokens: 5, prompt_cache_hit_tokens: 80 };
    let topLevel = false;
    installFetch(() => Response.json({
      choices: [{ message: { content: "ok" }, finish_reason: "stop", usage }],
      ...(topLevel ? { usage: { ...usage, prompt_cache_hit_tokens: 99 } } : {}),
    }));
    const send = () => opencodeGoProvider.withModelMetadata!(model, auth, undefined, () =>
      opencodeGoProvider.complete(request(model), auth),
    );
    expect((await send()).usage?.cachedPromptTokens).toBe(80);
    topLevel = true;
    expect((await send()).usage?.cachedPromptTokens).toBe(99);
  });
});

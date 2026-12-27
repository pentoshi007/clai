import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { buildCustomProvider } from "../../src/llm/custom-providers.js";
import { addCustomProvider, removeCustomProvider } from "../../src/store/config.js";
import { zenClientHeaders } from "../../src/llm/free-client.js";
import { withSessionAffinity } from "../../src/llm/session-affinity.js";
import {
  clearDegradedToolModels,
  clearTextOnlyModels,
  isTextOnlyModel,
  markDegradedToolModel,
  markTextOnlyModel,
} from "../../src/llm/tool-protocol.js";
import { resolveToolDialect } from "../../src/llm/capability/tool-dialect.js";

const main = "fallback-parent";
const first = `${main}:subagent:first`;
const sibling = `${main}:subagent:second`;
const auxiliary = `${main}:auxiliary`;
const sessions = [main, first, sibling, auxiliary];

afterEach(() => {
  for (const id of sessions) withSessionAffinity(id, clearTextOnlyModels);
  vi.unstubAllGlobals();
});

describe("cache-affecting fallbacks", () => {
  it.each(["opencode-go", "openai", "fireworks"] as const)("keeps %s tool rejections and turn degradation local", async (provider) => {
    const model = "same-model";
    const disabled = () => isTextOnlyModel(provider, model);
    const dialect = () => resolveToolDialect(provider, model, "native");
    await withSessionAffinity(main, async () => {
      const native = dialect();
      expect(native).not.toBe("none");
      await Promise.all([
        withSessionAffinity(first, async () => {
          markTextOnlyModel(provider, model);
          await Promise.resolve();
          expect(dialect()).toBe("none");
        }),
        withSessionAffinity(sibling, async () => {
          expect(dialect()).toBe(native);
          markDegradedToolModel(provider, model);
          await Promise.resolve();
          expect(disabled()).toBe(true);
        }),
        withSessionAffinity(auxiliary, async () => {
          expect(disabled()).toBe(false);
          clearTextOnlyModels();
        }),
      ]);
      expect(dialect()).toBe(native);
      clearTextOnlyModels();
      expect(withSessionAffinity(first, disabled)).toBe(true);
      expect(withSessionAffinity(sibling, disabled)).toBe(true);
      withSessionAffinity(sibling, clearDegradedToolModels);
      markDegradedToolModel(provider, model);
      expect(withSessionAffinity(sibling, dialect)).toBe(native);
      expect(withSessionAffinity(first, dialect)).toBe("none");
    });
  });

  it("keeps Zen's registered session and credentials but separates worker routing affinity", () => {
    const headers = () => zenClientHeaders("fixture");
    const firstPass = sessions.map((id) => withSessionAffinity(id, headers));
    expect(new Set(firstPass.map((entry) => entry["x-session-affinity"])).size).toBe(sessions.length);
    expect(firstPass).toEqual(sessions.map((id) => withSessionAffinity(id, headers)));
    for (const entry of firstPass) {
      expect(entry["x-opencode-session"]).toBe(headers()["x-opencode-session"]);
      expect(entry.authorization).toBe(headers().authorization);
    }
  });

  it("does not disable custom stream usage for other models or agents", async () => {
    const definition = addCustomProvider({
      id: "custom:fixture-strict", displayName: "Fixture", defaultModel: "one",
      baseUrl: "https://fixture.invalid/v1", api: "chat-completions",
    });
    onTestFinished(() => { removeCustomProvider(definition.id); });
    const provider = buildCustomProvider(definition);
    const usageRequests: boolean[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const body: { stream_options?: { include_usage: boolean } } = JSON.parse(String(init.body));
      usageRequests.push(Boolean(body.stream_options?.include_usage));
      if (usageRequests.length === 1) {
        return Response.json({ error: { message: "Unsupported parameter: 'stream_options'" } }, { status: 400 });
      }
      return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        headers: { "content-type": "text/event-stream" },
      });
    });
    const send = (scope: string, model = "one") => withSessionAffinity(scope, () => provider.stream!(
      { messages: [{ role: "user", content: "test" }], model }, { apiKey: "fixture" }, () => {},
    ));
    await send(first);
    await send(main);
    await send(sibling);
    await send(first, "two");
    await send(first);
    expect(usageRequests).toEqual([true, false, true, true, true, false]);
  });
});

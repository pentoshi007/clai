import { afterEach, describe, expect, it, vi } from "vitest";
import { clearModelCatalogFacts } from "../../src/llm/capabilities.js";
import { invalidateModelLists } from "../../src/llm/model-list-cache.js";
import { runWithKeyRotation } from "../../src/llm/routing/key-rotation.js";
import { getProvider, providerAuth } from "../../src/llm/routing/provider-selection.js";
import { getProviderSecret, setProviderKeys } from "../../src/store/keys.js";
import type { CompletionResult } from "../../src/types.js";

const normal = "fireworks";
const nexus = "fireworks-nexus";
const platformKey = "fw_platform_test";
const nexusKey = "fw_nexus_test";

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  invalidateModelLists();
  clearModelCatalogFacts();
  await setProviderKeys(normal, []);
  await setProviderKeys(nexus, []);
});

describe("Fireworks platform and Nexus accounts", () => {
  it("accepts the Fireworks env var but keeps stored account keys independent", async () => {
    vi.stubEnv("FIREWORKS_API_KEY", platformKey);
    vi.stubEnv("FIREWORKS_NEXUS_API_KEY", "");
    expect(await providerAuth(normal)).toMatchObject({ apiKey: platformKey });
    expect(await providerAuth(nexus)).toMatchObject({ apiKey: platformKey });
    vi.stubEnv("FIREWORKS_NEXUS_API_KEY", nexusKey);
    expect(await providerAuth(nexus)).toMatchObject({ apiKey: nexusKey });
    await setProviderKeys(normal, ["saved-platform-key"]);
    await setProviderKeys(nexus, ["saved-nexus-key"]);
    expect(await providerAuth(normal)).toMatchObject({ apiKey: "saved-platform-key" });
    expect(await providerAuth(nexus)).toMatchObject({ apiKey: "saved-nexus-key" });
  });

  it.each([normal, nexus] as const)("rotates depleted %s credits within that provider and retains usage", async (providerId) => {
    const provider = getProvider(providerId);
    const model = providerId === normal ? "accounts/fireworks/models/kimi-k2p6" : "coding-agent";
    const key = providerId === normal ? platformKey : nexusKey;
    await setProviderKeys(providerId, ["fw_exhausted_key", key]);
    const attempts: string[] = [];
    const emitKey = vi.fn();
    vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
      if (input.includes("/models")) return Response.json({ data: [{ id: model, use_cases: ["coding"] }] });
      if (providerId === normal && input.endsWith("/responses")) return new Response("Not Found", { status: 404 });
      expect(input).toBe("https://api.fireworks.ai/inference/v1/chat/completions");
      expect(String(init.body)).toContain(`"model":"${model}"`);
      const auth = new Headers(init.headers).get("authorization")!;
      attempts.push(auth);
      if (auth === "Bearer fw_exhausted_key") return Response.json({ error: { message: "Insufficient credits" } }, { status: 402 });
      return Response.json({
        choices: [{ message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 5000, completion_tokens: 15 },
      }, { headers: { "fireworks-prompt-tokens": "5000", "fireworks-cached-prompt-tokens": "4760" } });
    });
    const result = await runWithKeyRotation<CompletionResult>({
      providerId, provider, model, emitKey, initialAttemptReason: "initial", mode: "complete",
      request: { model, messages: [{ role: "user", content: "hi" }] },
    });
    expect(attempts).toEqual(["Bearer fw_exhausted_key", `Bearer ${key}`]);
    expect(emitKey).toHaveBeenCalledWith(expect.objectContaining({ type: "switch", reason: "insufficient credits (402)" }));
    expect(result.text).toBe("hello");
    expect(result.usage).toMatchObject({ cachedPromptTokens: 4760, promptTokens: 5000, completionTokens: 15 });
    await vi.waitFor(async () => expect((await getProviderSecret(providerId)).value).toBe(key));
  });
});

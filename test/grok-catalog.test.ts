import { afterEach, describe, expect, it, vi } from "vitest";
import { createTurnOutcome } from "../src/agent/turn-outcome.js";
import { clearModelCatalogFacts, displayReasoningEfforts, modelAcceptsImages, modelCatalogFacts } from "../src/llm/capabilities.js";
import { resetCatalogPrefetchState } from "../src/llm/catalog-prefetch.js";
import { providerAdvertisedContextWindow } from "../src/llm/context-windows.js";
import { GROK_BASE_URL, listGrokModels } from "../src/llm/grok-catalog.js";
import { listProviderModels } from "../src/llm/model-discovery.js";
import { invalidateModelLists } from "../src/llm/model-list-cache.js";
import { assertProvider, getEnvVar } from "../src/llm/provider.js";
import { resolveBuiltInProfile } from "../src/llm/provider-profiles.js";
import { completeWithProvider } from "../src/llm/router.js";
import { appendProviderKey, unsetProviderSecret } from "../src/store/keys.js";
import { detectCapabilities } from "../src/ui-core/bootstrap/capabilities.js";
import { createCompositionRoot } from "../src/ui-core/bootstrap/composition-root.js";
import { handleModel, handleReasoning, resolveModelsForProvider } from "../src/ui-core/commands/picker-commands.js";

const alpha = "xai-fixture-alpha";
const beta = "xai-fixture-beta";
const model = "grok-fixture-chat";
const alias = "grok-fixture-latest";
const docs = "https://docs.grok.com/developers/models.md";

function language(id: string, efforts: string[], images = true, aliases: string[] = []) {
  return { id, aliases, input_modalities: images ? ["text", "image"] : ["text"], output_modalities: ["text"], capabilities: { reasoning_effort: efforts, default_reasoning_effort: efforts.at(-1) } };
}

function ui() {
  return createCompositionRoot({
    agent: { runTurn: async () => createTurnOutcome({ status: "succeeded", answer: "", steps: 0, remainingCriteria: [] }) },
    persistence: { saveSession: async () => {}, loadPlan: async () => undefined, savePlan: async () => {}, deletePlan: async () => {} },
    capabilities: detectCapabilities({ env: {}, stdoutIsTTY: true, stdinIsTTY: true, columns: 120, rows: 40 }),
  });
}

function picker(services: ReturnType<typeof ui>) {
  const overlay = services.overlay.getState();
  if (overlay.kind !== "picker") throw new Error("Picker did not open");
  return overlay.request;
}

afterEach(async () => {
  await unsetProviderSecret("grok");
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetCatalogPrefetchState();
  invalidateModelLists("grok");
  clearModelCatalogFacts();
});

describe("Grok live catalog", () => {
  it("merges authenticated API metadata, refreshes model and effort pickers, and updates the context limit", async () => {
    vi.stubEnv("XAI_API_KEY", alpha);
    let context = 450_000;
    let efforts = ["low", "high", "xhigh"];
    let extra = [language("grok-fixture-old", [], false)];
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (!url.startsWith(GROK_BASE_URL)) throw new Error(`Unexpected catalog URL: ${url}`);
      expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${alpha}`);
      if (url.endsWith("/language-models")) return Response.json({ models: [language(model, efforts, true, [alias]), ...extra] });
      expect(url).toBe(`${GROK_BASE_URL}/models`);
      return Response.json({ data: [{ id: model, context_length: context }, ...extra.map(({ id }) => ({ id, context_length: 32_000 })), { id: "grok-imagine-image", image_price: 500 }] });
    });
    vi.stubGlobal("fetch", fetch);
    const grokFetches = () => fetch.mock.calls.filter(([url]) => url.startsWith(GROK_BASE_URL));
    const services = ui();
    try {
      services.session.setProvider("grok");
      services.session.setModel(model);
      await handleModel(services, { name: "model", args: "" });
      expect(picker(services).options.map(({ value }) => value)).toEqual([model, "grok-fixture-old", alias]);
      expect(picker(services).options[0]?.description).toBe("450,000 context · effort low, high, xhigh");
      expect(services.session.getState().contextLimit.tokens).toBe(450_000);
      expect(modelAcceptsImages("grok", model)).toBe(true);
      expect(modelAcceptsImages("grok", "grok-fixture-old")).toBe(false);
      expect(providerAdvertisedContextWindow("grok", alias)).toBe(450_000);
      expect(await listProviderModels("grok")).toHaveLength(3);
      expect(grokFetches()).toHaveLength(2);
      services.overlay.close();
      context = 760_000;
      efforts = ["none", "medium"];
      extra = [language("grok-fixture-new", ["low"], false)];
      await handleModel(services, { name: "model", args: "refresh" });
      expect(picker(services).options.map(({ value }) => value)).toEqual([model, "grok-fixture-new", alias]);
      expect(picker(services).options[0]?.description).toBe("760,000 context · effort off, medium");
      expect(services.session.getState().contextLimit.tokens).toBe(760_000);
      services.overlay.close();
      await handleReasoning(services, { name: "effort", args: "" });
      expect(picker(services).options.map(({ value }) => value)).toEqual(["off", "medium", "ultra"]);
      const notice = vi.spyOn(services.session, "notice");
      await handleReasoning(services, { name: "effort", args: "xhigh" });
      expect(notice).toHaveBeenCalledWith("warn", "Supported Grok efforts: off, medium");
      expect(grokFetches()).toHaveLength(4);
    } finally {
      services.dispose();
    }
  });

  it("reads missing context from the current official docs without credentials or mistaking the pricing threshold for capacity", async () => {
    let context = "1.25M";
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (url === docs) {
        expect(new Headers(init.headers).get("authorization")).toBeNull();
        return new Response(`| Model | Context | Price |\n| ${model} (≥ 200k prompt tokens) | ${context} | $2 |\n`);
      }
      if (url.endsWith("/language-models")) return Response.json({ models: [language(model, ["low"], true, [alias])] });
      return Response.json({ data: [{ id: model, context_length: null, long_context_threshold: 200_000 }] });
    });
    vi.stubGlobal("fetch", fetch);
    expect(await listGrokModels({ apiKey: alpha })).toEqual([model, alias]);
    expect(providerAdvertisedContextWindow("grok", alias)).toBe(1_250_000);
    context = "640k";
    invalidateModelLists("grok");
    await listGrokModels({ apiKey: alpha });
    expect(providerAdvertisedContextWindow("grok", alias)).toBe(640_000);
    expect(fetch).toHaveBeenCalledTimes(6);
  });

  it("reports an empty live catalog and labels unavailable discovery as known", async () => {
    vi.stubEnv("XAI_API_KEY", alpha);
    let status = 200;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => status === 200
      ? Response.json(url.endsWith("/language-models") ? { models: [] } : { data: [] })
      : Response.json({ error: { message: "invalid key" } }, { status })));
    expect(await resolveModelsForProvider("grok")).toEqual({ models: [], source: "live" });
    status = 401;
    expect(await resolveModelsForProvider("grok", undefined, { refresh: true })).toMatchObject({ source: "known", models: expect.arrayContaining(["grok-4.7"]), error: expect.stringContaining("401") });
    expect(assertProvider("X.AI")).toBe("grok");
    expect(getEnvVar("grok")).toBe("XAI_API_KEY");
  });

  it("separates catalog data by key and uses the successful key's exact capabilities during inference", async () => {
    await appendProviderKey("grok", alpha);
    await appendProviderKey("grok", beta);
    const calls: Array<{ key: string | null; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      const key = new Headers(init.headers).get("authorization");
      const primary = key === `Bearer ${alpha}`;
      if (url.endsWith("/language-models")) return Response.json({ models: [language(model, [primary ? "high" : "low"], !primary)] });
      if (url.endsWith("/models")) return Response.json({ data: [{ id: model, context_length: primary ? 125_000 : 450_000 }] });
      calls.push({ key, body: JSON.parse(String(init.body)) });
      if (primary) return Response.json({ error: { message: "rate limited" } }, { status: 429 });
      return Response.json({ status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }] });
    }));
    const result = await completeWithProvider({
      provider: "grok", model, thinking: { enabled: true, effort: "high" },
      messages: [{ role: "user", content: "What is this?", images: [{ mediaType: "image/png", dataBase64: "iVBORw0KGgo=" }] }],
    }, { maxRetries: 0, retryRateLimits: false, allowProviderFallback: false });
    expect(result.text).toBe("OK");
    expect(calls.map(({ key }) => key)).toEqual([`Bearer ${alpha}`, `Bearer ${beta}`]);
    expect(calls[0]?.body.reasoning).toEqual({ effort: "high" });
    expect(JSON.stringify(calls[0]?.body)).not.toContain("input_image");
    expect(calls[1]?.body.reasoning).toEqual({ effort: "low" });
    expect(JSON.stringify(calls[1]?.body)).toContain("input_image");
    expect(displayReasoningEfforts("grok", model)).toEqual(["low"]);
    expect(modelCatalogFacts("grok", model)?.contextTokens).toBe(450_000);
    expect(resolveBuiltInProfile({ provider: "grok", model })).toMatchObject({ route: { wireApi: "responses" }, cache: { kind: "automatic-prefix", affinityField: "prompt_cache_key" } });
  });
});

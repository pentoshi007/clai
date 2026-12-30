import { afterEach, describe, expect, it, vi } from "vitest";
import { clearModelCatalogFacts, displayReasoningEfforts, modelCatalogFacts, resetReasoningKnowledge } from "../../src/llm/capabilities.js";
import { modelMaxOutputTokens, resolveContextWindow } from "../../src/llm/context-windows.js";
import { metaProvider } from "../../src/llm/meta.js";
import { invalidateModelLists, MODEL_LIST_TTL_MS } from "../../src/llm/model-list-cache.js";
import { resolveBuiltInProfile } from "../../src/llm/provider-profiles.js";
import { reasoningOptionValues } from "../../src/ui-core/commands/pickers/search-reasoning.js";
import { buildWireResponse } from "../conformance/wire-fixtures.js";

const auth = { apiKey: "meta-fixture-one" };
const listing = "https://api.meta.ai/v1/models";
const clientCatalog = "https://api.meta.ai/muse-code/models";
const model = "muse-future-preview";
const route = { provider: "meta" as const, model };
const fullScale = ["minimal", "low", "medium", "high", "xhigh", "max"];

function clientRow(id: string, overrides: Record<string, unknown> = {}) {
  return { id, metadata: { "muse-code": {
    limit: { context: 1_007_997, output: 128_000 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    options: { reasoningEffort: "high" },
    variants: { deep: { reasoningEffort: "high" }, low: {}, other: { reasoningEffort: "low" } },
    ...overrides,
  } } };
}

function catalog(...data: readonly object[]) {
  return Response.json({ object: "list", data });
}

afterEach(() => {
  invalidateModelLists("meta");
  resetReasoningKnowledge();
  clearModelCatalogFacts();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Meta Model API discovery", () => {
  it.each(["muse-ember-1.0", "muse-ember-1.1"])("knows %s limits and effort levels when the client catalog is unavailable", async (id) => {
    vi.stubGlobal("fetch", async (url: string) => url === listing ? catalog({ id }) : new Response(null, { status: 403 }));
    expect(await metaProvider.listModels!(auth)).toEqual([id]);
    expect(modelCatalogFacts("meta", id)?.contextTokens).toBeUndefined();
    expect(resolveContextWindow({ provider: "meta", model: id })).toMatchObject({ tokens: 1_048_576, source: "model-table" });
    expect(reasoningOptionValues("meta", id)).toEqual(fullScale);
    expect(resolveBuiltInProfile({ provider: "meta", model: id })).toMatchObject({
      limits: { contextTokens: 1_048_576, outputTokens: 524_288 },
      reasoning: { generation: "mandatory", acceptedEfforts: fullScale, defaultEffort: "max" },
    });
  });

  it("enriches just the IDs from the key's listing with matching Muse Code capabilities", async () => {
    const fetch = vi.fn(async (url: string, _init: RequestInit) => url === listing
      ? catalog({ id: model }, { id: "plain" }, { id: model })
      : catalog(clientRow(model), clientRow("not-authorized"), clientRow("Plain")));
    vi.stubGlobal("fetch", fetch);
    expect(await metaProvider.listModels!(auth)).toEqual([model, "plain"]);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([listing, clientCatalog]);
    for (const [, init] of fetch.mock.calls) {
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${auth.apiKey}`);
    }
    expect(modelCatalogFacts("meta", "not-authorized")).toBeUndefined();
    expect(modelCatalogFacts("meta", "plain")).toEqual({ id: "plain" });
    expect(resolveContextWindow(route)).toMatchObject({ tokens: 1_007_997, source: "provider" });
    expect(modelMaxOutputTokens("meta", model)).toBe(128_000);
    expect(reasoningOptionValues("meta", model)).toEqual(["low", "high"]);
    expect(resolveBuiltInProfile(route)).toMatchObject({
      limits: { contextTokens: 1_007_997, outputTokens: 128_000 },
      reasoning: { generation: "mandatory", acceptedEfforts: ["low", "high"], defaultEffort: "high" },
    });
  });

  it("reads inline client metadata without an extra request and ignores invalid or disabled presets", async () => {
    const fetch = vi.fn(async () => catalog(clientRow(model, {
      variants: { low: { disabled: true }, fast: { reasoningEffort: "medium" }, high: { reasoningEffort: "bogus" }, max: null, random: {} },
    })));
    vi.stubGlobal("fetch", fetch);
    await metaProvider.listModels!(auth);
    expect(displayReasoningEfforts("meta", model)).toEqual(["medium"]);
    expect(modelCatalogFacts("meta", model)?.reasoning?.defaultEffort).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps direct limits, explicit negatives and empty controls ahead of supplemental metadata", async () => {
    vi.stubGlobal("fetch", async (url: string) => url === listing ? catalog(
      { id: model, context_length: 262_144, reasoning: { supported_efforts: ["max"] } },
      { id: "denied", reasoning: false },
      { id: "fixed", reasoning: { mandatory: true, supported_efforts: [] } },
      { id: "muse-ember-1.1", supported_reasoning_efforts: [] },
    ) : catalog(...[model, "denied", "fixed", "muse-ember-1.1"].map((id) => clientRow(id))));
    await metaProvider.listModels!(auth);
    expect(resolveContextWindow(route).tokens).toBe(262_144);
    expect(modelMaxOutputTokens("meta", model)).toBe(128_000);
    expect(reasoningOptionValues("meta", model)).toEqual(["max"]);
    expect(resolveBuiltInProfile(route).reasoning.defaultEffort).not.toBe("high");
    expect(reasoningOptionValues("meta", "denied")).toEqual(["off"]);
    expect(reasoningOptionValues("meta", "fixed")).toEqual([]);
    expect(reasoningOptionValues("meta", "muse-ember-1.1")).toEqual([]);
  });

  it("shares concurrent reads, expires facts per key and drops stale limits when metadata disappears", async () => {
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    let extra = [clientRow(model)];
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (url === listing) return catalog({ id: model });
      const first = new Headers(init.headers).get("authorization") === `Bearer ${auth.apiKey}`;
      return first ? catalog(...extra) : catalog();
    });
    vi.stubGlobal("fetch", fetch);
    await Promise.all([metaProvider.listModels!(auth), metaProvider.listModels!(auth)]);
    expect(fetch).toHaveBeenCalledTimes(2);
    await metaProvider.listModels!({ apiKey: "meta-fixture-two" });
    expect(resolveContextWindow(route).source).toBe("default");
    expect(modelMaxOutputTokens("meta", model)).toBeUndefined();
    expect(reasoningOptionValues("meta", model)).toEqual([]);
    await metaProvider.listModels!(auth);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(resolveContextWindow(route).tokens).toBe(1_007_997);
    extra = [];
    now += MODEL_LIST_TTL_MS;
    await metaProvider.listModels!(auth);
    expect(fetch).toHaveBeenCalledTimes(6);
    expect(resolveContextWindow(route).source).toBe("default");
    expect(displayReasoningEfforts("meta", model)).toBeUndefined();
  });

  it.each(["complete", "stream"] as const)("uses discovered efforts on a cold %s and sends only one generation", async (mode) => {
    const bodies: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url === listing) return catalog({ id: model });
      if (url === clientCatalog) return catalog(clientRow(model));
      bodies.push(String(init.body));
      return buildWireResponse("meta_responses", mode, "answer", model);
    });
    const input = { model, messages: [{ role: "user" as const, content: "Hello" }], thinking: { enabled: true, effort: "max" as const } };
    if (mode === "complete") await metaProvider.complete(input, auth);
    else await metaProvider.stream(input, auth, () => undefined);
    expect(bodies).toHaveLength(1);
    expect(JSON.parse(bodies[0]!)).toMatchObject({ model, reasoning: { effort: "high" } });
  });
});

describe("Meta model catalog UI and router integration", () => {
  it("skips client catalog fetches for known non-reasoning media models", async () => {
    const media = ["muse-image-2.0", "muse-video-2.0", "muse-realtime-voice-1.0"];
    const fetch = vi.fn(async () => catalog(...media.map((id) => ({ id }))));
    vi.stubGlobal("fetch", fetch);
    expect(await metaProvider.listModels!(auth)).toEqual(media.toSorted());
    expect(fetch).toHaveBeenCalledTimes(1);
    for (const id of media) {
      expect(reasoningOptionValues("meta", id)).toEqual(["off"]);
    }
  });

  it("shows live limits and effort options in model picker details and refreshes /effort", async () => {
    const { modelPickerDetails } = await import("../../src/ui-core/commands/pickers/model-details.js");
    const { handleReasoning } = await import("../../src/ui-core/commands/pickers/search-reasoning.js");
    const { createCompositionRoot } = await import("../../src/ui-core/bootstrap/composition-root.js");
    const { detectCapabilities } = await import("../../src/ui-core/bootstrap/capabilities.js");
    vi.stubEnv("MODEL_API_KEY", auth.apiKey);
    vi.stubGlobal("fetch", async (url: string) => url === listing ? catalog({ id: model }) : catalog(clientRow(model)));
    const app = createCompositionRoot({
      provider: "meta",
      model,
      noHistory: true,
      capabilities: detectCapabilities({ env: {}, stdoutIsTTY: true, stdinIsTTY: true, columns: 80, rows: 24 }),
    });
    try {
      await handleReasoning(app, { name: "effort", args: "" });
      const overlay = app.overlay.getState();
      expect(overlay.kind).toBe("picker");
      if (overlay.kind === "picker") {
        expect(overlay.request.options.map((option) => option.value)).toEqual(["low", "high", "ultra"]);
      }
      expect(modelPickerDetails("meta", model)).toBe("1,007,997 context · 128,000 output · effort low, high");
    } finally {
      app.dispose();
      vi.unstubAllEnvs();
    }
  });

  it("discovers efforts before the router sends a cold turn without probing", async () => {
    const { completeWithProvider } = await import("../../src/llm/router.js");
    const bodies: string[] = [];
    vi.stubEnv("MODEL_API_KEY", auth.apiKey);
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url === listing) return catalog({ id: model });
      if (url === clientCatalog) return catalog(clientRow(model));
      bodies.push(String(init.body));
      return buildWireResponse("meta_responses", "complete", "answer", model);
    });
    try {
      await completeWithProvider({
        provider: "meta",
        model,
        purpose: "turn",
        messages: [{ role: "user", content: "Hello" }],
        thinking: { enabled: true, effort: "max" },
      });
      expect(bodies).toHaveLength(1);
      expect(JSON.parse(bodies[0]!)).toMatchObject({ model, reasoning: { effort: "high" } });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

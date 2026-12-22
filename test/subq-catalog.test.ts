import { afterEach, describe, expect, it, vi } from "vitest";
import { createTurnOutcome } from "../src/agent/turn-outcome.js";
import { clearModelCatalogFacts, effectiveThinkingEffort, modelCatalogFacts, modelSupportsVision } from "../src/llm/capabilities.js";
import { SUBQ_FALLBACK_MODELS } from "../src/llm/subq-models.js";
import { modelContextWindow, modelMaxOutputTokens } from "../src/llm/context-windows.js";
import { resetCatalogPrefetchState } from "../src/llm/catalog-prefetch.js";
import { listProviderModels } from "../src/llm/model-discovery.js";
import { invalidateModelLists } from "../src/llm/model-list-cache.js";
import { assertProvider, getEnvVar } from "../src/llm/provider.js";
import { resolveBuiltInProfile } from "../src/llm/provider-profiles.js";
import { completeWithProvider } from "../src/llm/router.js";
import { appendProviderKey, getProviderKeys, unsetProviderSecret } from "../src/store/keys.js";
import { createCompositionRoot } from "../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../src/ui-core/bootstrap/capabilities.js";
import { handleModel, handleProvider, handleReasoning, resolveModelsForProvider } from "../src/ui-core/commands/picker-commands.js";
import { reasoningOptionValues } from "../src/ui-core/commands/pickers/search-reasoning.js";

const SAVANT = "subq-savant-1.4";
const SNAP = "subq-snap-1.3";
const keyOne = "test-catalog-subq-first";
const keyTwo = "test-catalog-subq-second";
const base = "https://api.subq.ai/v1";

afterEach(async () => {
  await unsetProviderSecret("subq");
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetCatalogPrefetchState();
  invalidateModelLists("subq");
  clearModelCatalogFacts();
});

function catalog(...entries: Array<Record<string, unknown>>) {
  return Response.json({ object: "list", data: entries });
}

function picker(services: ReturnType<typeof createCompositionRoot>) {
  const overlay = services.overlay.getState();
  if (overlay.kind !== "picker") throw new Error("Picker did not open");
  return overlay.request;
}

function ui() {
  return createCompositionRoot({
    agent: { runTurn: async () => createTurnOutcome({ status: "succeeded", answer: "", steps: 0, remainingCriteria: [] }) },
    persistence: { saveSession: async () => {}, loadPlan: async () => undefined, savePlan: async () => {}, deletePlan: async () => {} },
    capabilities: detectCapabilities({ env: {}, stdoutIsTTY: true, stdinIsTTY: true, columns: 120, rows: 40 }),
  });
}

describe("SubQ catalog and credentials", () => {
  it("uses the documented Savant limits and exact efforts when the API lists IDs only", async () => {
    vi.stubEnv("SUBQ_API_KEY", keyOne);
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe(`${base}/models`);
      expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${keyOne}`);
      return catalog({ id: SAVANT }, { id: SNAP });
    });
    vi.stubGlobal("fetch", fetch);
    expect(assertProvider("SubQ.ai")).toBe("subq");
    expect(getEnvVar("subq")).toBe("SUBQ_API_KEY");
    expect(await listProviderModels("subq")).toEqual([SAVANT]);
    expect(await listProviderModels("subq")).toEqual([SAVANT]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(modelContextWindow(SAVANT, "subq")).toBe(4_000_000);
    expect(modelMaxOutputTokens("subq", SAVANT)).toBe(128_000);
    expect(reasoningOptionValues("subq", SAVANT)).toEqual(["low", "high", "max"]);
    expect(effectiveThinkingEffort("subq", SAVANT, { enabled: false, effort: "none" })).toBe("high");
    expect(resolveBuiltInProfile({ provider: "subq", model: SAVANT })).toMatchObject({
      route: { wireApi: "responses" }, cache: { kind: "none-documented" }, reasoning: { generation: "mandatory", acceptedEfforts: ["low", "high", "max"] },
    });
  });

  it("supports Savant 1.5 before discovery, including saved sessions and the offline picker", () => {
    const model = "subq-savant-1.5";
    expect(SUBQ_FALLBACK_MODELS).toContain(model);
    expect(modelContextWindow(model, "subq")).toBe(4_000_000);
    expect(modelMaxOutputTokens("subq", model)).toBe(128_000);
    expect(modelSupportsVision("subq", model)).toBe(true);
    expect(reasoningOptionValues("subq", model)).toEqual(["low", "high", "max"]);
    expect(effectiveThinkingEffort("subq", model, undefined)).toBe("high");
    expect(resolveBuiltInProfile({ provider: "subq", model })).toMatchObject({
      route: { wireApi: "responses" }, capabilities: { tools: "supported", images: "supported" },
      reasoning: { generation: "mandatory", acceptedEfforts: ["low", "high", "max"] },
    });
  });
});

describe("SubQ release discovery", () => {
  it("populates the model picker, meter, effort controls and wire request for new ID-only Savant releases", async () => {
    const model = "subq-savant-2.7-preview";
    vi.stubEnv("SUBQ_API_KEY", keyOne);
    const submitted: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      if (url === `${base}/models`) return catalog(
        { id: "subq-savant-1.5", name: "SubQ Savant 1.5", object: "model" }, { id: model }, { id: SNAP },
        { id: `${model}-free` }, { id: "subq-savant-2.6", endpoints: ["/v1/chat/completions"] },
      );
      expect(url).toBe(`${base}/responses`);
      submitted.push(JSON.parse(String(init.body)));
      return Response.json({ status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Hi" }] }] });
    }));
    const services = ui();
    try {
      services.session.setProvider("subq");
      services.session.setModel(model);
      await handleModel(services, { name: "model", args: "" });
      const description = "4,000,000 context · 128,000 output";
      expect(picker(services).options).toMatchObject([{ value: "subq-savant-1.5", description }, { value: model, description, active: true }]);
      expect(services.session.getState().contextLimit.tokens).toBe(4_000_000);
      expect(modelSupportsVision("subq", model)).toBe(true);
      services.overlay.close();
      await handleReasoning(services, { name: "effort", args: "" });
      expect(picker(services).options.map(({ value }) => value)).toEqual(["low", "high", "max"]);
      expect(picker(services).title).toContain("always on");
      services.overlay.close();
      await handleReasoning(services, { name: "effort", args: "max" });
      await completeWithProvider({
        provider: "subq", model, purpose: "turn", messages: [{ role: "user", content: "Hi" }],
        thinking: services.session.getState().thinking, maxTokens: 150_000,
      }, { allowProviderFallback: false, maxRetries: 0 });
      expect(submitted).toMatchObject([{ model, reasoning: { effort: "max" }, max_output_tokens: 128_000 }]);
    } finally {
      services.dispose();
    }
  });
});

describe("SubQ direct model selection", () => {
  it("looks up an unfamiliar saved model on /effort without opening /model first", async () => {
    const model = "subq-savant-2.1";
    vi.stubEnv("SUBQ_API_KEY", keyOne);
    vi.stubGlobal("fetch", vi.fn(async () => catalog({ id: model, supported_reasoning_efforts: ["high", "max"] })));
    const services = ui();
    try {
      services.session.setProvider("subq");
      services.session.setModel(model);
      await handleReasoning(services, { name: "effort", args: "" });
      expect(picker(services).options.map(({ value }) => value)).toEqual(["high", "max"]);
      expect(services.session.getState().contextLimit.tokens).toBe(4_000_000);
    } finally {
      services.dispose();
    }
  });

  it.each([
    { supported_reasoning_efforts: [] },
    { supported_reasoning_efforts: ["ultra"] },
    { reasoning: { supported: false }, supported_reasoning_efforts: ["high"] },
    { reasoning: { supported_efforts: [] } },
  ])("does not offer unavailable efforts for %j", async (metadata) => {
    const model = "subq-savant-1.6";
    vi.stubEnv("SUBQ_API_KEY", keyOne);
    vi.stubGlobal("fetch", vi.fn(async () => catalog({ id: model, ...metadata })));
    expect(await listProviderModels("subq")).toEqual([model]);
    expect(reasoningOptionValues("subq", model)).toEqual([]);
    expect(effectiveThinkingEffort("subq", model, { enabled: true, effort: "high" })).toBeUndefined();
  });
});

describe("SubQ live capabilities", () => {
  it("respects live overrides, including explicit negatives, without inventing capabilities for other families", async () => {
    vi.stubEnv("SUBQ_API_KEY", keyOne);
    const model = "subq-savant-1.7";
    const limited = "subq-savant-1.8";
    const other = "subq-new-model";
    vi.stubGlobal("fetch", vi.fn(async () => catalog(
      { id: model, context_window: 5_000_000, supported_reasoning_efforts: ["low"], supports_vision: false, supports_tools: false },
      { id: limited, supports_reasoning: false, max_output_tokens: 36_000 },
      { id: other, supported_endpoints: ["/v1/responses/"], context_length: 600_000 },
    )));
    expect(await listProviderModels("subq")).toEqual([model, limited, other]);
    expect(modelCatalogFacts("subq", model)).toMatchObject({
      contextTokens: 5_000_000, maxOutputTokens: 128_000, vision: false, tools: false,
      reasoning: { mandatory: true, supportedEfforts: ["low"], defaultEffort: "low" },
    });
    expect(effectiveThinkingEffort("subq", model, { enabled: true, effort: "max" })).toBe("low");
    expect(modelSupportsVision("subq", model)).toBe(false);
    expect(modelMaxOutputTokens("subq", limited)).toBe(36_000);
    expect(reasoningOptionValues("subq", limited)).toEqual([]);
    expect(modelContextWindow(other, "subq")).toBe(600_000);
    expect(reasoningOptionValues("subq", other)).toEqual([]);
    expect(modelMaxOutputTokens("subq", other)).toBeUndefined();
  });

  it("shows limits immediately on provider switch and selects the available release", async () => {
    const model = "subq-savant-1.5";
    vi.stubEnv("SUBQ_API_KEY", keyOne);
    vi.stubGlobal("fetch", vi.fn(async () => catalog({ id: model })));
    const services = ui();
    try {
      handleProvider(services, { name: "provider", args: "subq" });
      await vi.waitFor(() => expect(services.overlay.getState().kind).toBe("picker"));
      expect(picker(services).options).toMatchObject([
        { value: model, description: "4,000,000 context · 128,000 output", active: true },
      ]);
      expect(services.session.getState().contextLimit.tokens).toBe(4_000_000);
    } finally {
      services.dispose();
    }
  });
});

describe("SubQ catalog refresh", () => {
  it("updates both model and effort pickers and the context meter on refresh", async () => {
    vi.stubEnv("SUBQ_API_KEY", keyOne);
    let context = 3_500_000;
    let efforts = ["low", "high", "max"];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      expect(url).toBe(`${base}/models`);
      return catalog({ id: SAVANT, context_window: context, max_output_tokens: 96_000, supported_reasoning_efforts: efforts }, { id: SNAP });
    }));
    const services = ui();
    try {
      services.session.setProvider("subq");
      services.session.setModel(SAVANT);
      await handleModel(services, { name: "model", args: "" });
      expect(picker(services).options).toMatchObject([{ value: SAVANT, description: "3,500,000 context · 96,000 output" }]);
      expect(services.session.getState().contextLimit.tokens).toBe(3_500_000);
      services.overlay.close();
      context = 2_250_000;
      efforts = ["high", "max", "medium", "none", "ultra"];
      await handleModel(services, { name: "model", args: "refresh" });
      expect(picker(services).options).toMatchObject([{ value: SAVANT, description: "2,250,000 context · 96,000 output" }]);
      expect(services.session.getState().contextLimit.tokens).toBe(2_250_000);
      services.overlay.close();
      handleReasoning(services, { name: "effort", args: "" });
      expect(picker(services).options.map(({ value }) => value)).toEqual(["high", "max"]);
      expect(picker(services).title).toContain("always on");
      const notice = vi.spyOn(services.session, "notice");
      handleReasoning(services, { name: "effort", args: "off" });
      expect(notice).toHaveBeenCalledWith("warn", "Supported SubQ efforts: high, max");
    } finally {
      services.dispose();
    }
  });

  it("does not advertise undiscoverable capabilities or turn a Decisions-only key into a Savant listing", async () => {
    vi.stubEnv("SUBQ_API_KEY", keyOne);
    const fetch = vi.fn(async () => catalog({ id: SNAP }));
    vi.stubGlobal("fetch", fetch);
    expect(await resolveModelsForProvider("subq")).toEqual({ models: [], source: "live" });
    expect(await resolveModelsForProvider("subq")).toEqual({ models: [], source: "live" });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(reasoningOptionValues("subq", "subq-savant-9.8")).toEqual([]);
    expect(modelCatalogFacts("subq", "subq-savant-9.8")).toBeUndefined();
  });
});

describe("SubQ key rotation", () => {
  it("discovers with another saved key and rotates inference on model_not_allowed using that key’s capabilities", async () => {
    await appendProviderKey("subq", keyOne);
    await appendProviderKey("subq", keyTwo);
    const submitted: Array<{ auth: string | null; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      const auth = new Headers(init.headers).get("authorization");
      if (url === `${base}/models`) {
        return auth === `Bearer ${keyOne}` ? catalog({ id: SNAP }) : catalog({ id: SAVANT, max_output_tokens: 64_000, supported_reasoning_efforts: ["low"] });
      }
      expect(url).toBe(`${base}/responses`);
      submitted.push({ auth, body: JSON.parse(String(init.body)) });
      if (auth === `Bearer ${keyOne}`) return Response.json({ error: { code: "model_not_allowed", message: "Model is not enabled" } }, { status: 403 });
      return Response.json({ id: "resp_rotated", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Rotated." }] }] });
    }));
    expect(await listProviderModels("subq")).toEqual([SAVANT]);
    const result = await completeWithProvider({
      provider: "subq", model: SAVANT, purpose: "turn", messages: [{ role: "user", content: "Say rotated." }],
      thinking: { enabled: true, effort: "max" }, maxTokens: 96_000,
    }, { allowProviderFallback: false, maxRetries: 0 });
    expect(result).toMatchObject({ provider: "subq", text: "Rotated." });
    expect(submitted).toMatchObject([
      { auth: `Bearer ${keyOne}`, body: { reasoning: { effort: "max" }, max_output_tokens: 96_000 } },
      { auth: `Bearer ${keyTwo}`, body: { reasoning: { effort: "low" }, max_output_tokens: 64_000 } },
    ]);
    await vi.waitFor(async () => expect((await getProviderKeys("subq")).activeIndex).toBe(1));
  });
});

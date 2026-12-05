import { afterEach, describe, expect, it, vi } from "vitest";
import { createTurnOutcome } from "../src/agent/turn-outcome.js";
import { clearModelCatalogFacts, effectiveThinkingEffort, modelCatalogFacts } from "../src/llm/capabilities.js";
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
import { handleModel, handleReasoning, resolveModelsForProvider } from "../src/ui-core/commands/picker-commands.js";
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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTurnOutcome } from "../../src/agent/turn-outcome.js";
import { resetReasoningKnowledge } from "../../src/llm/capabilities.js";
import { resetAntigravityAccountCache } from "../../src/llm/antigravity/antigravity.js";
import { resetAntigravityModelCatalog } from "../../src/llm/antigravity/antigravity-models.js";
import { resetCatalogPrefetchState } from "../../src/llm/catalog-prefetch.js";
import { invalidateModelLists } from "../../src/llm/model-list-cache.js";
import { createCompositionRoot, type AppServices } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { handleModel } from "../../src/ui-core/commands/picker-commands.js";
import { handleReasoning } from "../../src/ui-core/commands/pickers/search-reasoning.js";
import type { PickerOption } from "../../src/ui-core/rendering/picker-filter.js";
import { jsonResponse, LOADED_ACCOUNT } from "../helpers/antigravity-fixtures.js";

const TOKEN = "ya29.antigravity-live-catalog-token-0001";

const LIVE_CATALOG = {
  models: {
    "gemini-helium-high": {
      displayName: "Gemini Helium (High)",
      supportsImages: true,
      supportsThinking: true,
      maxTokens: 2_000_000,
      maxOutputTokens: 65_536,
      thinkingLevel: 3,
      model: "MODEL_PLACEHOLDER_M556",
    },
    "gemini-helium-low": {
      displayName: "Gemini Helium (Low)",
      supportsImages: true,
      supportsThinking: true,
      maxTokens: 2_000_000,
      maxOutputTokens: 65_536,
      thinkingLevel: 1,
      model: "MODEL_PLACEHOLDER_M558",
    },
    "gemini-4-hydrogen-high": {
      displayName: "Gemini Hydrogen (High)",
      supportsImages: true,
      supportsThinking: true,
      maxTokens: 512_000,
      maxOutputTokens: 32_768,
      thinkingLevel: 3,
      model: "MODEL_PLACEHOLDER_M525",
    },
  },
  agentModelSorts: [
    {
      displayName: "Recommended",
      groups: [
        {
          modelIds: [
            "gemini-helium-high",
            "gemini-helium-low",
            "gemini-4-hydrogen-high",
          ],
        },
      ],
    },
  ],
  groupedModels: {
    "gemini-helium": {
      displayName: "Gemini Helium",
      supportedThinkingLevels: [
        { thinkingSuffix: "low", thinkingDisplayName: "Low" },
        { thinkingSuffix: "high", thinkingDisplayName: "High" },
      ],
    },
    "gemini-4-hydrogen": {
      displayName: "Gemini Hydrogen",
      supportedThinkingLevels: [
        { thinkingSuffix: "medium", thinkingDisplayName: "Medium" },
        { thinkingSuffix: "high", thinkingDisplayName: "High" },
        { thinkingSuffix: "xhigh", thinkingDisplayName: "Extra High" },
      ],
    },
  },
};

const active = new Set<AppServices>();

function services(): AppServices {
  const result = createCompositionRoot({
    provider: "antigravity",
    model: "gemini-helium-high",
    noHistory: true,
    agent: {
      runTurn: async () =>
        createTurnOutcome({ status: "succeeded", answer: "", steps: 0, remainingCriteria: [] }),
    },
    persistence: {
      async saveSession() {},
      async loadPlan() {
        return undefined;
      },
      async savePlan() {},
      async deletePlan() {},
    },
    capabilities: detectCapabilities({
      env: {},
      stdoutIsTTY: true,
      stdinIsTTY: true,
      columns: 120,
      rows: 40,
    }),
  });
  active.add(result);
  return result;
}

function pickerOf(app: AppServices) {
  const overlay = app.overlay.getState();
  if (overlay.kind !== "picker") throw new Error("picker did not open");
  return overlay.request;
}

function stubAntigravityFetch(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (url: string) => {
    if (String(url).endsWith("/v1internal:loadCodeAssist")) return jsonResponse(LOADED_ACCOUNT);
    if (String(url).endsWith("/v1internal:fetchAvailableModels")) return jsonResponse(LIVE_CATALOG);
    throw new Error(`unexpected request: ${String(url)}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  vi.stubEnv("ANTIGRAVITY_API_KEY", TOKEN);
  resetCatalogPrefetchState();
  invalidateModelLists("antigravity");
  resetAntigravityAccountCache();
  resetAntigravityModelCatalog();
  resetReasoningKnowledge();
});

afterEach(() => {
  for (const app of active) app.dispose();
  active.clear();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetCatalogPrefetchState();
  invalidateModelLists("antigravity");
  resetAntigravityAccountCache();
  resetAntigravityModelCatalog();
  resetReasoningKnowledge();
});

describe("antigravity live model and effort pickers", () => {
  it("shows live context, output and effort details in the /model picker", async () => {
    stubAntigravityFetch();
    const app = services();

    await handleModel(app, { name: "model", args: "" });

    const picker = pickerOf(app);
    expect(picker.title).toBe("Models · Google Antigravity · live");
    const options = picker.options as readonly PickerOption[];
    expect(options.map((option) => option.value)).toEqual([
      "gemini-helium",
      "gemini-4-hydrogen",
    ]);
    expect(options.map((option) => option.description)).toEqual([
      "2,000,000 context · 65,536 output · effort low, high",
      "512,000 context · 32,768 output · effort medium, high, xhigh",
    ]);
  });

  it("fetches the live catalog before opening /effort and offers its supported levels", async () => {
    const fetchMock = stubAntigravityFetch();
    const app = services();

    await handleReasoning(app, { name: "effort", args: "" });

    const picker = pickerOf(app);
    expect(picker.title).toContain("always on");
    const values = (picker.options as readonly PickerOption[]).map((option) => option.value);
    expect(values).toEqual(["low", "high", "ultra"]);
    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls).toContain(
      "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
    );
    expect(urls.filter((url) => url.endsWith("/v1internal:loadCodeAssist"))).toHaveLength(1);
  });

  it("reuses the loaded catalog on later /effort calls and warns for unsupported levels", async () => {
    const fetchMock = stubAntigravityFetch();
    const app = services();
    await handleReasoning(app, { name: "effort", args: "" });
    app.overlay.close();
    fetchMock.mockClear();
    const notice = vi.spyOn(app.session, "notice");

    await handleReasoning(app, { name: "effort", args: "xhigh" });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(notice).toHaveBeenCalledWith("warn", "Supported Antigravity efforts: low, high");

    await handleReasoning(app, { name: "effort", args: "ultra" });

    expect(app.session.getState().thinking).toEqual({ enabled: true, effort: "max", ultra: true });
  });
});

import { afterEach, describe, expect, it } from "vitest";
import {
  getDefaultModel,
  getEnvVar,
  getProviderInfoText,
  normalizeProvider,
} from "../src/llm/provider.js";
import {
  modelContextWindow,
  modelMaxOutputTokens,
  resolveContextWindow,
} from "../src/llm/context-windows.js";
import { modelLayerFor } from "../src/llm/provider-model-layers.js";
import { resolveBuiltInProfile } from "../src/llm/provider-profiles.js";
import {
  displayReasoningEfforts,
  effectiveThinkingEffort,
  resetReasoningKnowledge,
} from "../src/llm/capabilities.js";
import { ingestModelCatalogEntries } from "../src/llm/wire/model-catalog.js";
import { reasoningOptionValues } from "../src/ui-core/commands/pickers/search-reasoning.js";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ANTIGRAVITY_EFFORTS,
  ANTIGRAVITY_STATIC_MODELS,
  antigravityDefaultModel,
  antigravityModelEffort,
  antigravityModelEfforts,
  antigravityModelMetadata,
  antigravityThinkingLevel,
  antigravityWireModel,
  parseAntigravityModelCatalog,
  resetAntigravityModelCatalog,
} from "../src/llm/antigravity/antigravity-models.js";
import { ANTIGRAVITY_DISPLAY_NAME } from "../src/llm/provider-identity.js";
import { resolveProviderCategory } from "../src/store/config.js";

afterEach(() => {
  resetAntigravityModelCatalog();
  resetReasoningKnowledge();
});

describe("antigravity provider identity", () => {
  it("normalizes every documented alias to antigravity", () => {
    for (const alias of [
      "antigravity",
      "agy",
      "Antigravity-CLI",
      "antigravitycli",
      "google-antigravity",
      "google antigravity",
      "GoogleAntigravity",
    ]) {
      expect(normalizeProvider(alias)).toBe("antigravity");
    }
    expect(normalizeProvider("not-a-provider")).toBeUndefined();
  });

  it("registers display name, default model, env var, category and limits", () => {
    expect(ANTIGRAVITY_DISPLAY_NAME).toBe("Google Antigravity");
    expect(getDefaultModel("antigravity")).toBe("gemini-helium");
    expect(ANTIGRAVITY_DEFAULT_MODEL).toBe("gemini-helium");
    expect(getEnvVar("antigravity")).toBe("ANTIGRAVITY_API_KEY");
    expect(resolveProviderCategory("antigravity")).toBe("free-cloud");
    expect(modelContextWindow("gemini-helium", "antigravity")).toBe(1_048_576);
    expect(modelContextWindow("gemini-helium-high", "antigravity")).toBe(1_048_576);
    expect(modelContextWindow("gemini-4-hydrogen-low", "antigravity")).toBe(1_048_576);
    for (const model of ["gemini-helium", "gemini-helium-high"]) {
      const layer = modelLayerFor("antigravity", model);
      expect(layer).toMatchObject({
        capabilities: { images: "supported" },
        reasoning: { generation: "mandatory", acceptedEfforts: ANTIGRAVITY_EFFORTS },
        limits: { contextTokens: 1_048_576, outputTokens: 262_144, source: "provider-doc" },
      });
      expect(modelMaxOutputTokens("antigravity", model, layer?.limits?.outputTokens)).toBe(262_144);
    }
  });

  it("documents the provider through /info", () => {
    const info = getProviderInfoText("antigravity");
    expect(info).toContain("Google Antigravity");
    expect(info).toContain("clai auth antigravity --import");
    expect(info).toContain("https://daily-cloudcode-pa.googleapis.com");
  });

  it("exposes the agy effort scale without an off switch", () => {
    expect(displayReasoningEfforts("antigravity", "gemini-helium-high")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(reasoningOptionValues("antigravity", "gemini-helium-high")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(effectiveThinkingEffort("antigravity", "gemini-helium-low", undefined)).toBe("low");
    expect(effectiveThinkingEffort("antigravity", "gemini-helium-low", { enabled: false })).toBe("low");
    expect(
      effectiveThinkingEffort("antigravity", "gemini-helium-low", { enabled: true, effort: "xhigh" }),
    ).toBe("xhigh");
  });
});

describe("antigravity model metadata", () => {
  it("describes the eight agy agent models", () => {
    expect(ANTIGRAVITY_STATIC_MODELS.map((model) => model.id)).toEqual([
      "gemini-helium-high",
      "gemini-helium-xhigh",
      "gemini-helium-medium",
      "gemini-helium-low",
      "gemini-4-hydrogen-high",
      "gemini-4-hydrogen-xhigh",
      "gemini-4-hydrogen-medium",
      "gemini-4-hydrogen-low",
    ]);
    for (const model of ANTIGRAVITY_STATIC_MODELS) {
      expect(model.maxTokens).toBe(1_048_576);
      expect(model.maxOutputTokens).toBe(262_144);
      expect(model.supportsImages).toBe(true);
      expect(model.supportsThinking).toBe(true);
      expect(model.modelEnum).toMatch(/^MODEL_PLACEHOLDER_M\d+$/);
    }
    expect(antigravityModelEffort("gemini-helium-low")).toBe("low");
    expect(antigravityModelEffort("gemini-4-hydrogen-medium")).toBe("medium");
    expect(antigravityModelEffort("gemini-4-hydrogen-xhigh")).toBe("xhigh");
    expect(antigravityModelEffort("gemini-helium-high")).toBe("high");
  });

  it("maps model defaults and explicit efforts to agy thinking levels", () => {
    expect(antigravityThinkingLevel("gemini-helium-high", undefined)).toBe("HIGH");
    expect(antigravityThinkingLevel("gemini-helium-low", undefined)).toBe("LOW");
    expect(antigravityThinkingLevel("gemini-helium-medium", undefined)).toBe("MEDIUM");
    expect(antigravityThinkingLevel("gemini-helium-xhigh", undefined)).toBe(100);
    expect(
      antigravityThinkingLevel("gemini-helium-high", { enabled: true, effort: "low" }),
    ).toBe("LOW");
    expect(
      antigravityThinkingLevel("gemini-helium-low", { enabled: true, effort: "xhigh" }),
    ).toBe(100);
    expect(
      antigravityThinkingLevel("gemini-helium-xhigh", { enabled: false, effort: "low" }),
    ).toBe(100);
  });

  it("parses the live fetchAvailableModels payload like agy", () => {
    const payload = {
      models: {
        "gemini-helium-high": {
          displayName: "Gemini Helium (High)",
          supportsImages: true,
          supportsThinking: true,
          recommended: true,
          maxTokens: 1_048_576,
          maxOutputTokens: 262_144,
          model: "MODEL_PLACEHOLDER_M556",
        },
        "gemini-helium-low": {
          displayName: "Gemini Helium (Low)",
          supportsImages: true,
          supportsThinking: true,
          recommended: true,
          maxTokens: 1_048_576,
          maxOutputTokens: 262_144,
          model: "MODEL_PLACEHOLDER_M558",
        },
        "gemini-4-hydrogen-xhigh": {
          displayName: "Gemini Hydrogen (XHigh)",
          supportsImages: true,
          supportsThinking: true,
          recommended: true,
          maxTokens: 1_048_576,
          maxOutputTokens: 262_144,
          model: "MODEL_PLACEHOLDER_M528",
        },
        "gemini-4-carbon-disabled": {
          displayName: "Gemini Carbon",
          supportsImages: true,
          supportsThinking: true,
          recommended: true,
          maxTokens: 1_048_576,
          maxOutputTokens: 262_144,
          disabled: true,
          model: "MODEL_PLACEHOLDER_M670",
        },
      },
      defaultAgentModelId: "gemini-helium-high",
      agentModelSorts: [
        {
          displayName: "Recommended",
          groups: [
            {
              modelIds: [
                "gemini-helium-high",
                "gemini-4-hydrogen-xhigh",
                "gemini-helium-low",
                "gemini-4-carbon-disabled",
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
            { thinkingSuffix: "medium", thinkingDisplayName: "Medium" },
            { thinkingSuffix: "high", thinkingDisplayName: "High" },
            { thinkingSuffix: "xhigh", thinkingDisplayName: "Extra High" },
          ],
        },
      },
    };

    const catalog = parseAntigravityModelCatalog(payload);
    expect(catalog.listed).toEqual(["gemini-helium", "gemini-4-hydrogen"]);
    const variantIds = [
      "gemini-helium-high",
      "gemini-helium-low",
      "gemini-4-hydrogen-xhigh",
      "gemini-4-carbon-disabled",
    ];
    expect(
      catalog.metadata
        .filter((model) => variantIds.includes(model.id))
        .map((model) => [model.id, model.thinkingLevel]),
    ).toEqual([
      ["gemini-helium-high", "HIGH"],
      ["gemini-helium-low", "LOW"],
      ["gemini-4-hydrogen-xhigh", 100],
      ["gemini-4-carbon-disabled", "HIGH"],
    ]);
    expect(antigravityModelMetadata("gemini-helium")).toMatchObject({
      displayName: "Gemini Helium",
      thinkingLevel: "HIGH",
      supportedEfforts: ["low", "medium", "high", "xhigh"],
    });
    expect(antigravityModelMetadata("gemini-helium-low")).toMatchObject({
      displayName: "Gemini Helium (Low)",
      modelEnum: "MODEL_PLACEHOLDER_M558",
      thinkingLevel: "LOW",
    });
    const lowEntry = catalog.catalogEntries.find((entry) => entry.id === "gemini-helium-low");
    expect(lowEntry).toEqual({
      id: "gemini-helium-low",
      name: "Gemini Helium (Low)",
      max_input_tokens: 1_048_576,
      max_output_tokens: 262_144,
      vision: true,
      reasoning: {
        supported: true,
        mandatory: true,
        supported_efforts: ["low", "medium", "high", "xhigh"],
      },
    });
    expect(catalog.catalogEntries.some((entry) => entry.id === "gemini-4-carbon-disabled")).toBe(false);
  });

  it("falls back to the static agy agent models when the catalog is unavailable", () => {
    const catalog = parseAntigravityModelCatalog({});
    expect(catalog.listed).toEqual(["gemini-helium", "gemini-4-hydrogen"]);
    expect(catalog.catalogEntries).toHaveLength(ANTIGRAVITY_STATIC_MODELS.length + 2);
    expect(antigravityDefaultModel()).toBe("gemini-helium");
  });

  it("derives family efforts from variant suffixes when groupedModels is empty", () => {
    const catalog = parseAntigravityModelCatalog({
      models: {
        "gemini-4-carbon-medium": {
          displayName: "Gemini 4 Carbon (Medium)",
          supportsImages: true,
          supportsThinking: true,
          thinkingLevel: 2,
          model: "MODEL_PLACEHOLDER_M438",
        },
        "gemini-4-carbon-high": {
          displayName: "Gemini 4 Carbon (High)",
          supportsImages: true,
          supportsThinking: true,
          thinkingLevel: 3,
          model: "MODEL_PLACEHOLDER_M439",
        },
        "gemini-4-carbon-low": {
          displayName: "Gemini 4 Carbon (Low)",
          supportsImages: true,
          supportsThinking: true,
          thinkingLevel: 1,
          model: "MODEL_PLACEHOLDER_M440",
        },
        "claude-opus-5-5-max": {
          displayName: "Claude Opus 5.5 (Max)",
          supportsImages: true,
          supportsThinking: true,
          thinkingLevel: 200,
          model: "MODEL_PLACEHOLDER_M501",
        },
        "claude-opus-5-5-high": {
          displayName: "Claude Opus 5.5 (High)",
          supportsImages: true,
          supportsThinking: true,
          thinkingLevel: 3,
          model: "MODEL_PLACEHOLDER_M502",
        },
        "claude-opus-5-5-medium": {
          displayName: "Claude Opus 5.5 (Medium)",
          supportsImages: true,
          supportsThinking: true,
          thinkingLevel: 2,
          model: "MODEL_PLACEHOLDER_M503",
        },
        "claude-opus-5-5-low": {
          displayName: "Claude Opus 5.5 (Low)",
          supportsImages: true,
          supportsThinking: true,
          thinkingLevel: 1,
          model: "MODEL_PLACEHOLDER_M504",
        },
      },
      defaultAgentModelId: "gemini-4-carbon-medium",
      agentModelSorts: [
        {
          groups: [
            {
              modelIds: [
                "gemini-4-carbon-medium",
                "gemini-4-carbon-high",
                "gemini-4-carbon-low",
                "claude-opus-5-5-max",
                "claude-opus-5-5-high",
                "claude-opus-5-5-medium",
                "claude-opus-5-5-low",
              ],
            },
          ],
        },
      ],
      groupedModels: {},
    });

    expect(catalog.listed).toEqual(["gemini-4-carbon", "claude-opus-5-5"]);
    expect(antigravityDefaultModel()).toBe("gemini-4-carbon");
    expect(antigravityModelMetadata("gemini-4-carbon")).toMatchObject({
      displayName: "Gemini 4 Carbon",
      thinkingLevel: "MEDIUM",
      modelEnum: "MODEL_PLACEHOLDER_M438",
      supportedEfforts: ["low", "medium", "high"],
    });
    expect(antigravityModelMetadata("claude-opus-5-5")).toMatchObject({
      displayName: "Claude Opus 5.5",
      thinkingLevel: "HIGH",
      modelEnum: "MODEL_PLACEHOLDER_M502",
      supportedEfforts: ["low", "medium", "high", "max"],
    });
    expect(antigravityModelMetadata("claude-opus-5-5-max")).toMatchObject({
      thinkingLevel: 200,
      supportedEfforts: ["low", "medium", "high", "max"],
    });
    expect(antigravityWireModel("gemini-4-carbon", undefined)).toBe("gemini-4-carbon-medium");
    expect(antigravityWireModel("gemini-4-carbon", { enabled: true, effort: "low" })).toBe(
      "gemini-4-carbon-low",
    );
    expect(antigravityWireModel("claude-opus-5-5", { enabled: true, effort: "max" })).toBe(
      "claude-opus-5-5-max",
    );
    expect(antigravityThinkingLevel("claude-opus-5-5", { enabled: true, effort: "max" })).toBe(200);
  });
});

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
    "gemini-4-hydrogen-xhigh": {
      displayName: "Gemini Hydrogen (XHigh)",
      supportsImages: true,
      supportsThinking: true,
      maxTokens: 512_000,
      maxOutputTokens: 32_768,
      thinkingLevel: 100,
      model: "MODEL_PLACEHOLDER_M528",
    },
    "gemini-3-flash": {
      displayName: "Gemini 3 Flash",
      supportsImages: true,
      supportsThinking: true,
      maxTokens: 1_000_000,
      maxOutputTokens: 65_536,
      thinkingLevel: 3,
    },
    "gemini-no-think": {
      displayName: "Gemini No Think",
      supportsImages: false,
      supportsThinking: false,
      maxTokens: 128_000,
      maxOutputTokens: 8_192,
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
            "gemini-3-flash",
            "gemini-no-think",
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
    "gemini-3-flash": {
      displayName: "Gemini 3 Flash",
      supportedThinkingLevels: [
        { thinkingSuffix: "minimal", thinkingDisplayName: "Minimal" },
        { thinkingSuffix: "low", thinkingDisplayName: "Low" },
        { thinkingSuffix: "high", thinkingDisplayName: "High" },
      ],
    },
  },
};

function ingestLiveCatalog(): void {
  const catalog = parseAntigravityModelCatalog(LIVE_CATALOG);
  ingestModelCatalogEntries("antigravity", catalog.catalogEntries);
}

describe("antigravity live catalog wiring", () => {
  it("drives context and output limits from the live fetchAvailableModels payload", () => {
    ingestLiveCatalog();
    expect(resolveContextWindow({ provider: "antigravity", model: "gemini-helium-high" })).toEqual({
      tokens: 2_000_000,
      source: "provider",
      providerTokens: 2_000_000,
      clampedToProvider: false,
    });
    expect(modelContextWindow("gemini-4-hydrogen-high", "antigravity")).toBe(512_000);
    expect(modelContextWindow("gemini-no-think", "antigravity")).toBe(128_000);
    expect(modelMaxOutputTokens("antigravity", "gemini-helium-high")).toBe(65_536);
    expect(modelMaxOutputTokens("antigravity", "gemini-4-hydrogen-high")).toBe(32_768);
    expect(modelMaxOutputTokens("antigravity", "gemini-no-think")).toBe(8_192);
  });

  it("drives /effort options from groupedModels supportedThinkingLevels", () => {
    ingestLiveCatalog();
    expect(displayReasoningEfforts("antigravity", "gemini-helium-high")).toEqual(["low", "high"]);
    expect(reasoningOptionValues("antigravity", "gemini-helium-high")).toEqual(["low", "high"]);
    expect(reasoningOptionValues("antigravity", "gemini-4-hydrogen-high")).toEqual(["medium", "high", "xhigh"]);
    expect(reasoningOptionValues("antigravity", "gemini-3-flash")).toEqual(["low", "high"]);
    expect(reasoningOptionValues("antigravity", "gemini-no-think")).toEqual([]);
    expect(antigravityModelEfforts("gemini-helium-high")).toEqual(["low", "high"]);
  });

  it("clamps explicit efforts to the live supported levels", () => {
    ingestLiveCatalog();
    expect(antigravityThinkingLevel("gemini-helium-high", { enabled: true, effort: "xhigh" })).toBe("HIGH");
    expect(antigravityThinkingLevel("gemini-4-hydrogen-high", { enabled: true, effort: "xhigh" })).toBe(100);
    expect(effectiveThinkingEffort("antigravity", "gemini-helium-high", { enabled: true, effort: "xhigh" })).toBe("high");
    expect(effectiveThinkingEffort("antigravity", "gemini-4-hydrogen-high", { enabled: true, effort: "low" })).toBe("medium");
  });

  it("resolves the built-in profile from live limits and efforts", () => {
    ingestLiveCatalog();
    const profile = resolveBuiltInProfile({ provider: "antigravity", model: "gemini-helium-high" });
    expect(profile.limits).toEqual({ contextTokens: 2_000_000, outputTokens: 65_536, source: "catalog" });
    expect(profile.reasoning.generation).toBe("mandatory");
    expect(profile.reasoning.acceptedEfforts).toEqual(["low", "high"]);
    expect(profile.capabilities.images).toBe("supported");
    expect(modelLayerFor("antigravity", "gemini-helium-high")).toMatchObject({
      reasoning: { generation: "mandatory", acceptedEfforts: ["low", "high"] },
      limits: { contextTokens: 2_000_000, outputTokens: 65_536, source: "catalog" },
    });
    const noThink = resolveBuiltInProfile({ provider: "antigravity", model: "gemini-no-think" });
    expect(noThink.reasoning.generation).toBe("none");
    expect(noThink.reasoning.acceptedEfforts).toEqual([]);
    expect(noThink.capabilities.images).toBe("unsupported");
  });

  it("maps base models and efforts to the live variant ids for requests", () => {
    ingestLiveCatalog();
    expect(antigravityWireModel("gemini-helium", undefined)).toBe("gemini-helium-high");
    expect(antigravityWireModel("gemini-helium", { enabled: true, effort: "low" })).toBe(
      "gemini-helium-low",
    );
    expect(antigravityWireModel("gemini-helium", { enabled: true, effort: "xhigh" })).toBe(
      "gemini-helium-high",
    );
    expect(antigravityWireModel("gemini-4-hydrogen", { enabled: true, effort: "xhigh" })).toBe(
      "gemini-4-hydrogen-xhigh",
    );
    expect(antigravityWireModel("gemini-3-flash", { enabled: true, effort: "low" })).toBe(
      "gemini-3-flash",
    );
  });

  it("keeps the static agy defaults as fallback when no live catalog is loaded", () => {
    expect(resolveContextWindow({ provider: "antigravity", model: "gemini-helium-high" })).toMatchObject({
      tokens: 1_048_576,
      source: "model-table",
    });
    expect(modelMaxOutputTokens("antigravity", "gemini-helium-high", 262_144)).toBe(262_144);
    expect(reasoningOptionValues("antigravity", "gemini-helium-high")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(modelLayerFor("antigravity", "gemini-helium-high")).toMatchObject({
      reasoning: { acceptedEfforts: ["low", "medium", "high", "xhigh"] },
      limits: { contextTokens: 1_048_576, outputTokens: 262_144, source: "provider-doc" },
    });
  });
});

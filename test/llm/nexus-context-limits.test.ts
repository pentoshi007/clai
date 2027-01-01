import { afterEach, describe, expect, it, vi } from "vitest";
import { clearModelCatalogFacts, modelCatalogFacts } from "../../src/llm/capabilities.js";
import { providerAdvertisedContextWindow, resolveContextWindow } from "../../src/llm/context-windows.js";
import { contextTokensFromDescription } from "../../src/llm/gateways/context-limits.js";
import { createGatewayCatalog } from "../../src/llm/gateways/catalog.js";
import { parseGatewayModels } from "../../src/llm/gateways/models.js";
import { gateways } from "../../src/llm/gateways/registry.js";
import { invalidateModelLists } from "../../src/llm/model-list-cache.js";
import { resolveRequestBudget } from "../../src/agent/request-budget.js";
import { modelPickerDetails } from "../../src/ui-core/commands/pickers/model-details.js";
import { handleModel } from "../../src/ui-core/commands/picker-commands.js";
import { createCompositionRoot, type AppServices } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";

const auth = { apiKey: "nexus-context-test-key" };
const apps: AppServices[] = [];

const k3FlashDescription =
  "Kimi K3.2 Flash is a fast, efficient multimodal reasoning model from Moonshot AI and the Flash counterpart to Kimi K3.1 Pro. It is built for high-throughput agentic coding, tool use and long-context work. It accepts text and image inputs and supports a 1-million-token context window. Reasoning depth is adjustable per request, from thinking off to maximum effort, so you can trade latency for quality.";

const liveShapedRows = [
  {
    id: "accounts/fireworks/models/kimi-k3p2-flash",
    object: "model",
    serverless_mode: "standard",
    inference_geo: "global",
    display_name: "Kimi K3.2 Flash",
    description: k3FlashDescription,
    use_cases: ["coding"],
    input_modalities: ["text", "image"],
    output_modalities: ["text"],
  },
  {
    id: "accounts/fireworks/models/kimi-k3p2-flash",
    object: "model",
    serverless_mode: "standard",
    inference_geo: "us",
    usage_identifier: "accounts/fireworks/routers/kimi-k3p2-flash-us",
    display_name: "Kimi K3.2 Flash",
    description: k3FlashDescription,
    use_cases: ["coding"],
    input_modalities: ["text", "image"],
    output_modalities: ["text"],
  },
  {
    id: "firerouter/auto",
    object: "model",
    kind: "router",
    usage_identifier: "auto",
    aliases: ["firerouter/auto"],
    display_name: "FireRouter Auto",
    description: "Routes each request to a model selected by FireRouter. Usage is billed at the price of the selected model.",
  },
];

afterEach(() => {
  for (const app of apps.splice(0)) app.dispose();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  invalidateModelLists();
  clearModelCatalogFacts();
});

describe("description context extraction", () => {
  it.each([
    ["supports a 1-million-token context window.", 1_000_000],
    ["with a 1M-token context window", 1_000_000],
    ["at up to 1M token context scale", 1_000_000],
    ["262K context, text only.", 262_000],
    ["context window of up to 512k tokens", 512_000],
    ["context length: 1,048,576 tokens", 1_048_576],
    ["context window is 1M", 1_000_000],
    ["context window supports 200K tokens", 200_000],
    ["a 1.5M context window", 1_500_000],
    ["2 million token context", 2_000_000],
    ["a 1048576-token context window", 1_048_576],
  ])("extracts %s -> %s", (text, expected) => {
    expect(contextTokensFromDescription(text)).toBe(expected);
  });

  it.each([
    "sliding-window layers (2,048-token window) for every full-attention layer",
    "3B active parameters and long-context work",
    "context window for 70B parameters",
    "context window of 70",
    "It has 70B parameters. Context is great.",
    "2 context window",
    "long-context agentic coding",
    "",
  ])("ignores non-context or unsafe figures in %s", (text) => {
    expect(contextTokensFromDescription(text)).toBeUndefined();
  });

  it("returns undefined for non-string descriptions", () => {
    expect(contextTokensFromDescription(undefined)).toBeUndefined();
    expect(contextTokensFromDescription(1048576)).toBeUndefined();
  });
});

describe("Nexus live context limit derivation", () => {
  it("derives context limits for models whose live rows omit context_length, including router aliases", () => {
    const models = parseGatewayModels("fireworks-nexus", { data: liveShapedRows });
    const byId = new Map(models.map((model) => [model.id, model]));
    expect(byId.get("kimi-k3p2-flash")?.contextTokens).toBe(1_000_000);
    expect(byId.get("kimi-k3p2-flash-us")?.contextTokens).toBe(1_000_000);
    expect(byId.get("kimi-k3p2-flash-us")?.canonicalModel).toBe("kimi-k3p2-flash");
    expect(byId.has("auto")).toBe(true);
    expect(byId.has("firerouter/auto")).toBe(false);
  });

  it("always prefers server numeric context_length over description text", () => {
    const models = parseGatewayModels("fireworks-nexus", {
      data: [{
        id: "accounts/fireworks/models/minimax-m3",
        context_length: 512_000,
        description: "A model with 1M context running.",
        use_cases: ["coding"],
      }],
    });
    expect(models[0]?.contextTokens).toBe(512_000);
  });

  it("derives limits for unseen future model names without per-model rules", () => {
    const models = parseGatewayModels("fireworks-nexus", {
      data: [
        { id: "accounts/fireworks/models/nova-x9-turbo", description: "Context window of up to 256k tokens with tools.", use_cases: ["coding"] },
        { id: "accounts/fireworks/models/orion-7-flash", description: "Built for a 2-million-token context window.", use_cases: ["coding"] },
      ],
    });
    expect(models.map((model) => [model.id, model.contextTokens])).toEqual([
      ["nova-x9-turbo", 256_000],
      ["orion-7-flash", 2_000_000],
    ]);
  });

  it("never lets a later tier row erase known limits and shares canonical limits with aliases", () => {
    const models = parseGatewayModels("fireworks-nexus", {
      data: [
        { id: "accounts/fireworks/models/future-m", context_length: 262_144, max_output_tokens: 32_768, use_cases: ["coding"] },
        { id: "accounts/fireworks/models/future-m", serverless_mode: "flex", usage_identifier: "accounts/fireworks/routers/future-m-flex", use_cases: ["coding"] },
        { id: "accounts/fireworks/models/future-m", usage_identifier: "accounts/fireworks/routers/future-m-us", use_cases: ["coding"] },
      ],
    });
    const byId = new Map(models.map((model) => [model.id, model]));
    expect(byId.get("future-m")?.contextTokens).toBe(262_144);
    expect(byId.get("future-m")?.maxOutputTokens).toBe(32_768);
    expect(byId.get("future-m-flex")?.contextTokens).toBe(262_144);
    expect(byId.get("future-m-us")?.contextTokens).toBe(262_144);
  });

  it("leaves contextTokens undefined when neither numeric fields nor description provide a limit", () => {
    const models = parseGatewayModels("fireworks-nexus", {
      data: [{ id: "accounts/fireworks/models/mystery-1", description: "A new model.", use_cases: ["coding"] }],
    });
    expect(models[0]?.contextTokens).toBeUndefined();
  });
});

describe("Nexus catalog context resolution across lookup forms", () => {
  it("resolves short ids, full model paths, full router paths, and scoped request lookups to provider limits", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ data: liveShapedRows })));
    const catalog = createGatewayCatalog("fireworks-nexus");
    const ids = await catalog.listModels(auth);
    expect(ids).toContain("kimi-k3p2-flash");
    expect(ids).toContain("kimi-k3p2-flash-us");
    expect(ids).toContain("auto");
    expect(ids).not.toContain("firerouter/auto");

    for (const model of [
      "kimi-k3p2-flash",
      "kimi-k3p2-flash-us",
      "accounts/fireworks/models/kimi-k3p2-flash",
      "accounts/fireworks/routers/kimi-k3p2-flash-us",
    ]) {
      expect(providerAdvertisedContextWindow("fireworks-nexus", model)).toBe(1_000_000);
      expect(resolveContextWindow({ provider: "fireworks-nexus", model })).toMatchObject({
        tokens: 1_000_000,
        source: "provider",
      });
      expect(modelPickerDetails("fireworks-nexus", model)).toContain("1,000,000 context");
    }

    const budget = resolveRequestBudget({ provider: "fireworks-nexus", model: "kimi-k3p2-flash" });
    expect(budget.windowTokens).toBe(1_000_000);
    expect(budget.windowSource).toBe("provider");

    await catalog.withModelMetadata("accounts/fireworks/models/kimi-k3p2-flash", auth, undefined, async (resolved) => {
      expect(resolved).toBe("accounts/fireworks/models/kimi-k3p2-flash");
      expect(modelCatalogFacts("fireworks-nexus", "accounts/fireworks/routers/kimi-k3p2-flash-us")?.contextTokens).toBe(1_000_000);
      expect(resolveContextWindow({ provider: "fireworks-nexus", model: resolved }).tokens).toBe(1_000_000);
    });
  });

  it("shows the derived context in the shared model picker and session status limit used by both UIs", async () => {
    vi.stubEnv(gateways["fireworks-nexus"].envVar, auth.apiKey);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ data: liveShapedRows })));
    const app = createCompositionRoot({
      provider: "fireworks-nexus",
      model: "auto",
      noHistory: true,
      capabilities: detectCapabilities({ env: {}, stdoutIsTTY: true, stdinIsTTY: true, columns: 80, rows: 24 }),
    });
    apps.push(app);

    await handleModel(app, { name: "model", args: "" });
    const state = app.overlay.getState();
    if (state.kind !== "picker") throw new Error("Expected model picker");
    const values = state.request.options.map((option) => option.value);
    expect(values.filter((value) => value === "auto")).toHaveLength(1);
    expect(values).not.toContain("firerouter/auto");
    expect(state.request.options.find((option) => option.value === "auto")).toMatchObject({
      label: "Nexus Auto",
      description: "Choose a model automatically each turn",
    });
    expect(state.request.options.find((option) => option.value === "kimi-k3p2-flash")).toMatchObject({
      description: "1,000,000 context",
    });
    expect(state.request.options.find((option) => option.value === "kimi-k3p2-flash-us")).toMatchObject({
      description: "1,000,000 context",
    });

    app.overlay.selectPicker("kimi-k3p2-flash");
    const session = app.session.getState();
    expect(session.model).toBe("kimi-k3p2-flash");
    expect(session.contextLimit).toMatchObject({ tokens: 1_000_000, source: "model-catalog" });
    expect(session.contextChip).toContain("1M");
  });
});

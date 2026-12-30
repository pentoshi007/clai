import { afterEach, describe, expect, it, vi } from "vitest";
import { clearModelCatalogFacts } from "../../src/llm/capabilities.js";
import { resetCatalogPrefetchState } from "../../src/llm/catalog-prefetch.js";
import { CATALOG_DEFAULT, gateways, gatewayIds } from "../../src/llm/gateways/registry.js";
import { invalidateModelLists } from "../../src/llm/model-list-cache.js";
import { createCompositionRoot, type AppServices } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { handleModel, handleProvider } from "../../src/ui-core/commands/picker-commands.js";
import { handleReasoning } from "../../src/ui-core/commands/pickers/search-reasoning.js";
import { published } from "../llm/catalog-wire-fixtures.js";

const apps: AppServices[] = [];

function setup(provider: "openkodo" | "fireworks-nexus" = "openkodo") {
  vi.stubEnv(gateways[provider].envVar, "picker-test-key");
  const app = createCompositionRoot({
    provider, model: provider === "fireworks-nexus" ? "auto" : CATALOG_DEFAULT, noHistory: true,
    capabilities: detectCapabilities({ env: {}, stdoutIsTTY: true, stdinIsTTY: true, columns: 80, rows: 24 }),
  });
  apps.push(app);
  return app;
}

function picker(app: AppServices) {
  const state = app.overlay.getState();
  if (state.kind !== "picker") throw new Error("Expected picker");
  return state.request;
}

afterEach(() => {
  for (const app of apps.splice(0)) app.dispose();
  resetCatalogPrefetchState();
  invalidateModelLists();
  clearModelCatalogFacts();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("shared classic and native gateway pickers", () => {
  it("lists both Fireworks options and all six gateway endpoints", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ data: [] }));
    const app = setup();
    handleProvider(app, { name: "provider", args: "" });
    await vi.waitFor(() => expect(app.overlay.getState().kind).toBe("picker"));
    const { options } = picker(app);
    for (const id of gatewayIds) {
      expect(options).toContainEqual(expect.objectContaining({
        value: id, label: gateways[id].displayName, description: `(${gateways[id].baseUrl})`,
      }));
    }
    expect(options).toContainEqual(expect.objectContaining({ value: "fireworks" }));
  });

  it("renders the live default and only the server's effort choices, including after refresh", async () => {
    let data: Record<string, unknown>[] = [published, { id: "plain-model" }];
    vi.stubGlobal("fetch", async () => Response.json({ data }));
    const app = setup();
    const notice = vi.spyOn(app.session, "notice");
    await handleModel(app, { name: "model", args: "" });
    expect(picker(app)).toMatchObject({
      title: "Models · OpenKodo · live", twoLine: true,
      options: [
        { value: published.id, active: true, description: "69,001 context · 5,031 output · effort off, high" },
        { value: "plain-model", active: false, description: undefined },
      ],
    });
    app.overlay.close();
    await handleReasoning(app, { name: "effort", args: "" });
    expect(picker(app).options.map((option) => option.value)).toEqual(["off", "high"]);
    app.overlay.close();
    await handleReasoning(app, { name: "effort", args: "low" });
    expect(notice).toHaveBeenCalledWith("warn", "Supported OpenKodo efforts: off, high");
    data = [{ id: published.id }];
    await handleModel(app, { name: "model", args: "refresh" });
    expect(picker(app).options[0]?.description).toBeUndefined();
    app.overlay.close();
    await handleReasoning(app, { name: "effort", args: "" });
    expect(notice).toHaveBeenCalledWith("info", expect.stringContaining("no advertised effort controls"));
    expect(app.overlay.getState().kind).not.toBe("picker");
  });
});

it("shows every Nexus coding page, router and alias next to Auto and sends the selected model", async () => {
  const { getProvider } = await import("../../src/llm/router.js");
  const { buildWireResponse } = await import("../conformance/wire-fixtures.js");
  const pages: string[] = [];
  const requests: string[] = [];
  let refresh = false;
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/chat/completions")) {
      requests.push(String(init.body));
      return buildWireResponse("chat_completions", "complete", "answer", "2-code");
    }
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer picker-test-key");
    expect(url.pathname).toBe("/v1/serverless/models");
    expect(url.searchParams.get("use_cases")).toBe("coding");
    const page = url.searchParams.get("pageToken") ?? "first";
    pages.push(page);
    if (refresh) return Response.json({ data: [{ id: "auto" }, { id: "new-code", use_cases: ["coding"] }] });
    if (page === "first") return Response.json({
      data: [
        { name: "accounts/fireworks/models/first", use_cases: ["coding"], aliases: ["accounts/fireworks/routers/first-latest"], context_length: 69801 },
        { id: "not-code", use_cases: ["translation"] },
      ], next_page_token: "page+2=",
    });
    if (page === "page+2=") return Response.json({
      data: [{ name: "accounts/fireworks/models/second", useCases: ["coding"], usageIdentifier: "accounts/fireworks/routers/second-fast" }],
      nextPageToken: "last",
    });
    return Response.json({ data: [{ id: "2-code", use_cases: ["coding"], supports_tools: false }] });
  });
  const app = setup("fireworks-nexus");
  await handleModel(app, { name: "model", args: "" });
  expect(pages).toEqual(["first", "page+2=", "last"]);
  const choices = picker(app).options;
  expect(choices.map(({ value }) => value)).toEqual(["auto", "first", "first-latest", "second", "second-fast", "2-code"]);
  expect(choices[0]).toMatchObject({ active: true, label: "Nexus Auto" });
  expect(choices[2]?.description).toBe("69,801 context");
  app.overlay.selectPicker("2-code");
  const { model } = app.session.getState();
  expect(model).toBe("2-code");
  await getProvider("fireworks-nexus").complete({ model, messages: [{ role: "user", content: "hi" }] }, { apiKey: "picker-test-key" });
  expect(requests[0]).toContain('"model":"2-code"');
  refresh = true;
  await handleModel(app, { name: "model", args: "refresh" });
  expect(picker(app).options.map(({ value }) => value)).toEqual(["auto", "new-code"]);
  app.overlay.selectPicker("auto");
  expect(app.session.getState().model).toBe("auto");
});

it("shows only live custom limits and effort choices, dropping removed capabilities on refresh", async () => {
  const { addCustomProvider, removeCustomProvider } = await import("../../src/store/config.js");
  const { invalidateCustomProviderCache } = await import("../../src/llm/custom-providers.js");
  const provider = "private-catalog" as import("../../src/types.js").ProviderId;
  let data: Record<string, unknown>[] = [published];
  vi.stubGlobal("fetch", async () => Response.json({ data }));
  addCustomProvider({
    id: provider, api: "responses", baseUrl: "https://local.example/v1", displayName: "Private catalog",
    defaultModel: published.id, profile: { authType: "none-keyless" },
  });
  const app = createCompositionRoot({
    provider, model: published.id, noHistory: true,
    capabilities: detectCapabilities({ env: {}, stdoutIsTTY: true, stdinIsTTY: true, columns: 80, rows: 24 }),
  });
  try {
    const notice = vi.spyOn(app.session, "notice");
    await handleModel(app, { name: "model", args: "" });
    expect(picker(app)).toMatchObject({
      title: "Models · Private catalog · live", twoLine: true,
      options: [{ value: published.id, active: true, description: "69,001 context · 5,031 output · effort off, high" }],
    });
    app.overlay.close();
    await handleReasoning(app, { name: "effort", args: "" });
    expect(picker(app).options.map((option) => option.value)).toEqual(["off", "high"]);
    app.overlay.close();
    await handleReasoning(app, { name: "effort", args: "ultra" });
    expect(notice).toHaveBeenCalledWith("warn", "Supported Private catalog efforts: off, high");
    data = [{ id: published.id }];
    await handleModel(app, { name: "model", args: "refresh" });
    expect(picker(app).options[0]?.description).toBeUndefined();
    app.overlay.close();
    await handleReasoning(app, { name: "effort", args: "" });
    expect(notice).toHaveBeenCalledWith("info", expect.stringContaining("no advertised effort controls"));
  } finally {
    app.dispose();
    removeCustomProvider(provider);
    invalidateCustomProviderCache(provider);
  }
});

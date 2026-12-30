import { afterEach, describe, expect, it, vi } from "vitest";
import { clearModelCatalogFacts, resetReasoningKnowledge } from "../../src/llm/capabilities.js";
import { resetCatalogPrefetchState } from "../../src/llm/catalog-prefetch.js";
import { CATALOG_DEFAULT, gateways, gatewayIds } from "../../src/llm/gateways/registry.js";
import { invalidateModelLists } from "../../src/llm/model-list-cache.js";
import { completeWithProvider } from "../../src/llm/router.js";
import { resetEffortPreflightForTesting } from "../../src/llm/wire/effort-preflight.js";
import { createCompositionRoot, type AppServices } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { handleModel, handleProvider } from "../../src/ui-core/commands/picker-commands.js";
import { handleReasoning } from "../../src/ui-core/commands/pickers/search-reasoning.js";
import { published } from "../llm/catalog-wire-fixtures.js";

const apps: AppServices[] = [];
const CHECKED_LADDER = ["off", "low", "medium", "high", "xhigh", "max", "ultra"];
const ULTRA = { enabled: true, effort: "max", ultra: true };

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
  resetReasoningKnowledge();
  resetEffortPreflightForTesting();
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

  it("renders the server's effort choices, then the checked ladder once a refresh drops them", async () => {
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
    expect(picker(app).options.map((option) => option.value)).toEqual(["off", "high", "ultra"]);
    app.overlay.close();
    await handleReasoning(app, { name: "effort", args: "low" });
    expect(notice).toHaveBeenCalledWith("warn", "Supported OpenKodo efforts: off, high");
    data = [{ id: published.id }];
    await handleModel(app, { name: "model", args: "refresh" });
    expect(picker(app).options[0]?.description).toBeUndefined();
    app.overlay.close();
    await handleReasoning(app, { name: "effort", args: "" });
    expect(picker(app).title).toBe("Reasoning · OpenKodo · checked on use");
    expect(picker(app).options.map((option) => option.value)).toEqual(CHECKED_LADDER);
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

it("shows live custom limits and effort choices, then the checked ladder once a refresh drops them", async () => {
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
    expect(picker(app).options.map((option) => option.value)).toEqual(["off", "high", "ultra"]);
    app.overlay.close();
    await handleReasoning(app, { name: "effort", args: "ultra" });
    expect(notice).toHaveBeenCalledWith("info", `thinking → ultra · high for ${provider}/${published.id} · orchestration on`);
    expect(app.session.getState().thinking).toEqual(ULTRA);
    expect(app.session.subagents.enabled).toBe(true);
    data = [{ id: published.id }];
    await handleModel(app, { name: "model", args: "refresh" });
    expect(picker(app).options[0]?.description).toBeUndefined();
    app.overlay.close();
    await handleReasoning(app, { name: "effort", args: "" });
    expect(picker(app).title).toBe("Reasoning · Private catalog · checked on use");
    expect(picker(app).options.map((option) => option.value)).toEqual(CHECKED_LADDER);
    expect(picker(app).options.find((option) => option.active)?.value).toBe("ultra");
  } finally {
    app.dispose();
    removeCustomProvider(provider);
    invalidateCustomProviderCache(provider);
  }
});

it("runs ultra at the highest effort an unpublished route accepts", async () => {
  const sent: string[] = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    if (String(input).includes("/models")) return Response.json({ data: [{ id: "plain-model" }] });
    const effort = String((JSON.parse(String(init?.body)) as Record<string, unknown>).reasoning_effort);
    sent.push(effort);
    if (effort === "max" || effort === "xhigh") {
      return Response.json({ error: { message: "Invalid request. Check the request parameters." } }, { status: 400 });
    }
    return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
  });
  const app = setup();
  app.session.setModel("plain-model");
  const notice = vi.spyOn(app.session, "notice");
  const pick = async (level: string) => {
    notice.mockClear();
    await handleReasoning(app, { name: "effort", args: level });
    return notice.mock.calls[0]?.[1];
  };
  const turn = () => completeWithProvider({
    provider: "openkodo", model: "plain-model", purpose: "turn",
    messages: [{ role: "user", content: "hi" }], thinking: app.session.getState().thinking,
  });

  await pick("low");
  await turn();
  expect(await pick("ultra")).toContain("ultra · highest that works for openkodo/plain-model");
  await turn();
  expect(sent).toEqual(["low", "low", "max", "xhigh", "high", "high"]);
  expect(await pick("ultra")).toContain("ultra · high for openkodo/plain-model");
  expect(app.session.subagents.enabled).toBe(true);
});

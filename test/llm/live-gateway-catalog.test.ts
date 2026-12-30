import { afterEach, describe, expect, it, vi } from "vitest";
import { createGatewayCatalog } from "../../src/llm/gateways/catalog.js";
import { parseGatewayModels } from "../../src/llm/gateways/models.js";
import { gatewayWire } from "../../src/llm/gateways/routes.js";
import { CATALOG_DEFAULT, gatewayIds, gateways } from "../../src/llm/gateways/registry.js";
import { clearModelCatalogFacts, displayReasoningEfforts, effectiveThinkingEffort, modelCatalogFacts, modelVisionSupport } from "../../src/llm/capabilities.js";
import { providerAdvertisedContextWindow, resolveContextWindow } from "../../src/llm/context-windows.js";
import { invalidateModelLists } from "../../src/llm/model-list-cache.js";
import { normalizeProvider } from "../../src/llm/provider.js";

const auth = { apiKey: "fixture-key" };
const entry = { id: "gpt-5", context_length: 41123, max_output_tokens: 7192, reasoning_efforts: ["low", "max"] };
const nexusRow = {
  id: "accounts/fireworks/models/gpt-oss-120b", object: "model", context_length: 41123,
  use_cases: ["coding"], input_modalities: ["text"], output_modalities: ["text"],
};
const response = (...data: unknown[]) => Response.json({ data });
const catalogFixture = (id: string) => id === "fireworks-nexus"
  ? { row: nexusRow, model: "gpt-oss-120b", efforts: [], sent: undefined }
  : { row: entry, model: entry.id, efforts: ["low", "max"], sent: "max" };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  invalidateModelLists();
  clearModelCatalogFacts();
});

describe("live gateway catalogs", () => {
  it.each(gatewayIds)("uses only server limits and efforts for %s, including after refresh", async (id) => {
    const { row, model, efforts, sent } = catalogFixture(id);
    const get = vi.fn().mockResolvedValueOnce(response(row, { id: "embed-small" }))
      .mockResolvedValueOnce(response({ id: model, reasoning: true }))
      .mockResolvedValueOnce(response());
    vi.stubGlobal("fetch", get);
    expect(normalizeProvider(id)).toBe(id);
    const catalog = createGatewayCatalog(id);
    expect(await catalog.listModels(auth)).toEqual([model]);
    expect(providerAdvertisedContextWindow(id, model)).toBe(41123);
    expect(displayReasoningEfforts(id, model)).toEqual(efforts);
    expect(effectiveThinkingEffort(id, model, { enabled: true, effort: "high" })).toBe(sent);
    expect(get).toHaveBeenCalledWith(id === "fireworks-nexus" ? "https://api.fireworks.ai/v1/serverless/models?use_cases=coding" : `${gateways[id].baseUrl}/models`,
      expect.objectContaining({ headers: expect.objectContaining({ authorization: `Bearer ${auth.apiKey}` }), redirect: "error" }));
    invalidateModelLists(id);
    await catalog.listModels({ ...auth, baseUrl: "https://example.test/v1" });
    expect(displayReasoningEfforts(id, model)).toEqual([]);
    expect(effectiveThinkingEffort(id, model, { enabled: true, effort: "high" })).toBeUndefined();
    expect(providerAdvertisedContextWindow(id, model)).toBeUndefined();
    expect(resolveContextWindow({ provider: id, model }).source).toBe("default");
    invalidateModelLists(id);
    expect(await catalog.listModels(auth)).toEqual([]);
    expect(modelCatalogFacts(id, model)).toBeUndefined();
  });

  it("joins RouterPlus public limits only to authenticated IDs without leaking credentials", async () => {
    const get = vi.fn().mockResolvedValueOnce(response({ id: "a", architecture: { input_modalities: ["image"] } },
      { id: "b", architecture: { output_modalities: ["image"] } }))
      .mockResolvedValueOnce(Response.json({ models: [{ id: "a", context_length: 78231 }, { id: "private" }] }));
    vi.stubGlobal("fetch", get);
    expect(await createGatewayCatalog("routerplus").listModels(auth)).toEqual(["a"]);
    expect(get.mock.calls[1]?.[0]).toBe("https://app.routerplus.com/api/models.json");
    expect(get.mock.calls[1]?.[1].headers).toEqual({ accept: "application/json" });
    expect(providerAdvertisedContextWindow("routerplus", "a")).toBe(78231);
    expect(modelVisionSupport("routerplus", "a")).toBe("yes");
  });

  it("inherits Nexus metadata on published short aliases only", () => {
    const rows = parseGatewayModels("fireworks-nexus", { data: [{ ...nexusRow, id: "accounts/fireworks/models/test", aliases: ["accounts/fireworks/routers/new"], input_modalities: ["text", "image"] }] });
    expect(rows.map((facts) => facts.id)).toEqual(["test", "new"]);
    expect(rows[1]).toMatchObject({ vision: true, contextTokens: 41123, canonicalModel: "test" });
  });

  it("honors Command Code endpoint restrictions and ignores non-chat APIs", () => {
    const rows = parseGatewayModels("commandcode", { data: [
      { id: "first", supported_endpoints: ["/messages"] },
      { id: "second", supported_endpoints: ["/v1/responses"] },
      { id: "third", supported_endpoints: ["/systemone"] },
    ] });
    expect(rows.map((row) => gatewayWire("commandcode", row.id, row))).toEqual(["anthropic-messages", "responses"]);
    vi.stubEnv("COMMANDCODE_API", "chat");
    expect(() => gatewayWire("commandcode", "first", rows[0])).toThrow("unavailable");
  });

  it("keeps concurrent keys and endpoint capabilities isolated, resolves the live default and shares a pending fetch", async () => {
    const get = vi.fn().mockImplementation(async (url: string, init: RequestInit) => {
      const key = new Headers(init.headers).get("authorization");
      const effort = url.includes("other.test") ? "medium" : key === "Bearer fixture-key" ? "high" : "low";
      return response({ id: "first", supports_tools: false }, { id: "new", reasoning: { efforts: [effort] } });
    });
    vi.stubGlobal("fetch", get);
    const catalog = createGatewayCatalog("openkodo");
    const calls = [auth, auth, { apiKey: "second-key" }, { ...auth, baseUrl: "https://other.test" }];
    const results = await Promise.all(calls.map((key) => catalog.withModelMetadata(CATALOG_DEFAULT, key, undefined, async (model) => {
      await Promise.resolve();
      return [model, displayReasoningEfforts("openkodo", "new")];
    })));
    expect(results).toEqual([["new", ["high"]], ["new", ["high"]], ["new", ["low"]], ["new", ["medium"]]]);
    expect(get).toHaveBeenCalledTimes(3);
  });

  it("does not send a rejected key, fabricate defaults, or resurrect an invalidated request", async () => {
    const pending = Promise.withResolvers<Response>();
    vi.stubGlobal("fetch", vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(response()).mockResolvedValueOnce(new Response("invalid", { status: 401 })));
    const catalog = createGatewayCatalog("tarka");
    const first = catalog.listModels(auth);
    invalidateModelLists("tarka");
    await expect(catalog.withModelMetadata(CATALOG_DEFAULT, auth, undefined, vi.fn())).rejects.toThrow("No chat models");
    pending.resolve(response(entry));
    await first;
    expect(modelCatalogFacts("tarka", entry.id)).toBeUndefined();
    const send = vi.fn();
    await expect(catalog.withModelMetadata(entry.id, auth, undefined, send)).rejects.toMatchObject({ status: 401 });
    expect(send).not.toHaveBeenCalled();
  });
});

it("rejects a cyclic Nexus cursor instead of publishing a truncated catalog", async () => {
  const get = vi.fn(async () => Response.json({ data: [nexusRow], nextPageToken: "same" }));
  vi.stubGlobal("fetch", get);
  await expect(createGatewayCatalog("fireworks-nexus").listModels(auth)).rejects.toThrow("pagination");
  expect(get).toHaveBeenCalledTimes(2);
  expect(modelCatalogFacts("fireworks-nexus", "gpt-oss-120b")).toBeUndefined();
});

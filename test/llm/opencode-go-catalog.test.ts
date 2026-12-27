import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearModelCatalogFacts,
  displayReasoningEfforts,
  effectiveThinkingEffort,
  resetReasoningKnowledge,
} from "../../src/llm/capabilities.js";
import { invalidateModelLists } from "../../src/llm/model-list-cache.js";
import { opencodeGoProvider } from "../../src/llm/opencode-go.js";
import {
  listOpenCodeGoModels,
  opencodeGoApiBase,
  opencodeGoConnection,
  parseOpenCodeGoCatalog,
  resetOpenCodeGoCatalogForTesting,
  withOpenCodeGoModelMetadata,
} from "../../src/llm/opencode-go-catalog.js";
import { providerWireApi } from "../../src/llm/provider-profiles.js";
import { getActiveProviderEndpoint, setProviderEndpoints } from "../../src/store/config.js";
import { ANTHROPIC, OPENAI, auth, catalogPayload, request, streamFor } from "./opencode-go-fixtures.js";

beforeEach(() => {
  vi.stubEnv("OPENCODE_GO_BASE_URL", undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetOpenCodeGoCatalogForTesting();
  clearModelCatalogFacts();
  resetReasoningKnowledge();
});

function captureRequests(entry: object) {
  const calls: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/v1/models")) return Response.json({ data: [entry] });
    calls.push(JSON.parse(String(init.body)));
    return streamFor(url);
  });
  return calls;
}

describe("OpenCode Go catalog routing", () => {
  it("keeps the OpenAI-only fallback list usable when models.dev metadata is absent", () => {
    const catalog = parseOpenCodeGoCatalog({ data: [
      { id: "glm-5.3", object: "model", name: "glm-5.3" },
      { id: "text-embedding-3-small", object: "model" },
      { id: "gemini-decision-1", object: "model" },
      { id: "speech", type: "speech" },
      { id: "no-chat", api: { embeddings: {} } },
      { id: " " },
      null,
    ] });
    expect(catalog.ids).toEqual(["glm-5.3"]);
    expect(catalog.models[0]?.wireApi).toBe("chat-completions");
  });

  it("only selects a recommended API that is present in the response", () => {
    const catalog = parseOpenCodeGoCatalog({ data: [{
      id: "example",
      type: "chat",
      recommended_api: "responses",
      api: { messages: { base_url: ANTHROPIC } },
    }] });
    expect(catalog.models[0]).toMatchObject({ wireApi: "anthropic-messages", apiBaseUrl: ANTHROPIC });
  });

  it("does not send the key to an unrelated host or outside the subscription route", () => {
    const connection = opencodeGoConnection(auth);
    const base = (apiBaseUrl: string) => opencodeGoApiBase(connection, "responses", { id: "test", apiBaseUrl });
    expect(base("https://other.invalid/v1")).toBe(OPENAI);
    expect(base("https://opencode.ai/inference/go/../openai/v1")).toBe(OPENAI);
    expect(base("https://opencode.ai/inference/go/alternate/v1/")).toBe("https://opencode.ai/inference/go/alternate/v1");
  });

  it("uses the configured Go environment override ahead of saved endpoints", () => {
    setProviderEndpoints("opencode-go", ["https://saved.invalid/go"]);
    vi.stubEnv("OPENCODE_GO_BASE_URL", "https://proxy.invalid/go/openai/v1/");
    const baseUrl = getActiveProviderEndpoint("opencode-go");
    expect(baseUrl).toBe(process.env.OPENCODE_GO_BASE_URL);
    const proxy = opencodeGoConnection({ ...auth, baseUrl: "https://saved.invalid/go" });
    expect(opencodeGoApiBase(proxy, "responses", { id: "test", apiBaseUrl: OPENAI })).toBe("https://proxy.invalid/go/openai/v1");
  });
});

describe("OpenCode Go catalog isolation", () => {
  it("does not inherit the previous key's wire API when another key has no metadata", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(catalogPayload())).mockRejectedValueOnce(new Error("offline"));
    vi.stubGlobal("fetch", fetch);
    const model = "gpt-6-luna";
    await listOpenCodeGoModels(auth);
    expect(providerWireApi("opencode-go", model)).toBe("responses");
    await withOpenCodeGoModelMetadata(model, { apiKey: "second-fixture" }, undefined, async () => {
      expect(providerWireApi("opencode-go", model)).toBe("chat-completions");
      expect(displayReasoningEfforts("opencode-go", model)).toEqual([]);
    });
    expect(providerWireApi("opencode-go", model)).toBe("responses");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps catalog requests shared when one caller aborts and refreshes after invalidation", async () => {
    let finish!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => { finish = resolve; });
    const fetch = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce(Response.json({ data: [] }));
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    const run = vi.fn(async () => "unexpected");
    const aborted = withOpenCodeGoModelMetadata("glm-5.4", auth, controller.signal, run);
    const list = listOpenCodeGoModels(auth);
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
    expect(run).not.toHaveBeenCalled();
    finish(Response.json(catalogPayload()));
    await expect(list).resolves.toContain("glm-5.4");
    await expect(listOpenCodeGoModels(auth)).resolves.toContain("glm-5.4");
    expect(fetch).toHaveBeenCalledTimes(1);
    invalidateModelLists("opencode-go");
    await expect(listOpenCodeGoModels(auth)).resolves.toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe("OpenCode Go request controls", () => {
  it("maps enabled effort to an enabled level on none/high models and preserves explicit off", async () => {
    const model = "hy4";
    const calls = captureRequests({
      id: model,
      api: { "chat-completions": { base_url: OPENAI } },
      capabilities: { reasoning: { supported: true, effort: ["none", "high"] } },
    });
    await withOpenCodeGoModelMetadata(model, auth, undefined, async () => {
      for (const enabled of [true, false]) {
        const req = request(model, { thinking: { enabled, effort: "minimal" } });
        await opencodeGoProvider.stream!(req, auth, () => {});
      }
    });
    expect(calls.map((body) => body.reasoning_effort)).toEqual(["high", "none"]);
    expect(effectiveThinkingEffort("opencode-go", model, { enabled: true, effort: "minimal" })).toBe("high");
  });

  it.each(["responses", "messages", "generate-content"])("omits tools disabled by the %s catalog", async (wire) => {
    const model = "text-only";
    const calls = captureRequests({
      id: model,
      api: { [wire]: {} },
      capabilities: { temperature: false, tools: { supported: false } },
    });
    await withOpenCodeGoModelMetadata(model, auth, undefined, () =>
      opencodeGoProvider.stream!(request(model, { temperature: 0.7 }), auth, () => {}),
    );
    expect(calls[0]?.tools).toBeUndefined();
    expect(calls[0]?.tool_choice).toBeUndefined();
    expect(JSON.stringify(calls[0])).not.toContain('"temperature"');
  });

  it("respects the selected API's tool choices without exposing other tools when a caller pins one", async () => {
    const model = "glm-5.4";
    const calls = captureRequests({
      id: model,
      api: { "chat-completions": { capabilities: { tools: { choice: ["auto"] } } } },
    });
    const req = request(model, { toolChoice: { type: "function", name: "shell.exec" } });
    const tool = req.tools![0]!;
    req.tools = [tool, { ...tool, name: "other", wireName: "other" }];
    await withOpenCodeGoModelMetadata(model, auth, undefined, () =>
      opencodeGoProvider.stream!(req, auth, () => {}),
    );
    expect(calls[0]?.tool_choice).toBe("auto");
    expect(calls[0]?.tools).toMatchObject([{ function: { name: "shell_exec" } }]);
    expect(req.tools).toHaveLength(2);
  });
});

describe("OpenCode Go output limits", () => {
  it("keeps the thinking budget inside the model limits and reserves space for an answer", async () => {
    const model = "budget-model";
    const calls = captureRequests({
      id: model,
      api: { messages: {} },
      capabilities: { reasoning: { supported: true, budget: { min: 2048, max: 32768 } } },
      limit: { output: 8192 },
    });
    await withOpenCodeGoModelMetadata(model, auth, undefined, async () => {
      for (const effort of ["minimal", "max"] as const) {
        const req = request(model, { thinking: { enabled: true, effort }, maxTokens: 32_000 });
        await opencodeGoProvider.stream!(req, auth, () => {});
      }
    });
    expect(calls).toMatchObject([
      { thinking: { budget_tokens: 2048 }, max_tokens: 8192 },
      { thinking: { budget_tokens: 7168 }, max_tokens: 8192 },
    ]);
  });
});

describe("OpenCode Go subscription check", () => {
  it.each([401, 403])("rejects HTTP %i even with a warm public model list", async (status) => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json(catalogPayload()))
      .mockResolvedValueOnce(Response.json({ error: { type: "AuthError" } }, { status }));
    vi.stubGlobal("fetch", fetch);
    await listOpenCodeGoModels(auth);
    await expect(opencodeGoProvider.ping(auth)).rejects.toMatchObject({ status });
    expect(fetch).toHaveBeenLastCalledWith("https://opencode.ai/inference/go/v1/usage", expect.objectContaining({
      headers: expect.objectContaining({ authorization: `Bearer ${auth.apiKey}` }), redirect: "error",
    }));
  });

  it("accepts a rate-limited subscriber, but not a catalog in place of usage", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ usage: { weekly: { status: "rate-limited", percent: 100 } } }))
      .mockResolvedValueOnce(Response.json(catalogPayload()))
      .mockResolvedValueOnce(Response.json(catalogPayload()));
    vi.stubGlobal("fetch", fetch);
    await expect(opencodeGoProvider.ping(auth)).resolves.toBeUndefined();
    expect(fetch).toHaveBeenLastCalledWith("https://opencode.ai/inference/go/v1/models", expect.anything());
    await expect(opencodeGoProvider.ping(auth)).rejects.toThrow("invalid usage response");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("does not assume custom gateways implement subscriber usage", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(catalogPayload()));
    vi.stubGlobal("fetch", fetch);
    await opencodeGoProvider.ping({ ...auth, baseUrl: "https://proxy.invalid/go" });
    expect(fetch).toHaveBeenCalledExactlyOnceWith("https://proxy.invalid/go/v1/models", expect.anything());
  });
});

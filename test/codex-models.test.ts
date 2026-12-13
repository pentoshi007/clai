import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codexFallbackModels, codexProvider, resetCodexModelCache } from "../src/llm/codex.js";
import { encodeCodexKey } from "../src/llm/codex-auth.js";
import { displayReasoningEfforts, modelCatalogFacts, resetReasoningKnowledge } from "../src/llm/capabilities.js";

const ACCOUNT_ID = "00000000-0000-0000-0000-000000000000";

function testKey(accessToken = "acc-test-0000000000"): string {
  return encodeCodexKey({ accessToken, accountId: ACCOUNT_ID });
}

const catalog = {
  models: [
    { slug: "gpt-5.1-codex", display_name: "GPT 5.1 Codex" },
    { slug: "gpt-5.1", display_name: "GPT 5.1" },
    { slug: "o3", display_name: "o3" },
  ],
};

function catalogResponse() {
  return new Response(JSON.stringify(catalog), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("Codex provider", () => {
  beforeEach(() => resetCodexModelCache());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const baseTime = Date.now();

  it("lists the slug catalog and sends Codex client headers", async () => {
    const fetchMock = vi.fn(async () => catalogResponse());
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(Date, "now").mockReturnValue(baseTime);

    const result = await codexProvider.listModels!({ apiKey: testKey() });

    expect(result).toEqual(["gpt-5.1", "gpt-5.1-codex", "o3"]);

    const call = fetchMock.mock.calls[0]!;
    expect(String(call[0])).toContain("/backend-api/codex/models");
    expect(String(call[0])).toContain("client_version=");
    const options = call[1] as RequestInit;
    expect(options.headers).toMatchObject({
      authorization: "Bearer acc-test-0000000000",
      "chatgpt-account-id": ACCOUNT_ID,
      originator: "codex_cli_rs",
    });
    expect(String((options.headers as Record<string, string>)["User-Agent"])).toMatch(
      /^codex_cli_rs\//,
    );
  });

  it("caches the model list for five minutes", async () => {
    const fetchMock = vi.fn(async () => catalogResponse());
    vi.stubGlobal("fetch", fetchMock);
    const time = baseTime + 5 * 60 * 60 * 1000;
    vi.spyOn(Date, "now").mockReturnValue(time);
    await codexProvider.listModels!({ apiKey: testKey() });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.spyOn(Date, "now").mockReturnValue(time + 10_000);
    const result = await codexProvider.listModels!({ apiKey: testKey() });
    expect(result.length).toBeGreaterThan(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("lists Fast variants beside eligible models with the same capabilities", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ models: [
      { slug: "older-fast-capable", priority: 4, service_tiers: [], additional_speed_tiers: ["fast"] },
      { slug: "hidden", visibility: "hide", service_tiers: [{ id: "priority" }] },
      { slug: "regular", priority: 3, service_tiers: [{ id: "ultrafast" }] },
      {
        slug: "new-model",
        priority: 1,
        service_tiers: [{ id: "priority", name: "Fast" }],
        default_service_tier: "priority",
        supported_reasoning_levels: [{ effort: "low" }, { effort: "xhigh" }],
        default_reasoning_level: "low",
        context_window: 200_000,
        input_modalities: ["text", "image"],
      },
      { slug: "new-model-2", priority: 2, service_tiers: [{ id: "priority" }] },
      { slug: "new-model-2-fast", priority: 5 },
    ] })));

    expect(await codexProvider.listModels!({ apiKey: testKey() })).toEqual([
      "new-model", "new-model-fast", "new-model-2", "regular",
      "older-fast-capable", "older-fast-capable-fast", "new-model-2-fast",
    ]);
    expect(modelCatalogFacts("codex", "new-model-fast")).toEqual({
      ...modelCatalogFacts("codex", "new-model"),
      id: "new-model-fast",
      canonicalModel: "new-model",
    });
    expect(displayReasoningEfforts("codex", "new-model-fast")).toEqual(["low", "xhigh"]);
    expect(modelCatalogFacts("codex", "new-model-2-fast")?.canonicalModel).toBeUndefined();
  });

  it("reuses catalog facts, restores them after a reset and keeps Fast scoped to the account", async () => {
    const model = "gpt-6.3-astra";
    const fast = `${model}-fast`;
    expect(codexFallbackModels).toContain(model);
    expect(codexFallbackModels).toContain(fast);
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const first = new Headers(init?.headers).get("chatgpt-account-id") === ACCOUNT_ID;
      return Response.json({ models: [{
        slug: model, context_window: first ? 272_000 : 100_000,
        service_tiers: first ? [{ id: "priority" }] : [],
      }] });
    });
    vi.stubGlobal("fetch", fetchMock);
    const auth = { apiKey: testKey() };
    const other = { apiKey: encodeCodexKey({ accessToken: "other-token", accountId: "other-account" }) };
    const listed = await codexProvider.listModels!(auth);
    const facts = modelCatalogFacts("codex", model);
    listed.pop();
    expect(await codexProvider.listModels!(auth)).toEqual([model, fast]);
    expect(modelCatalogFacts("codex", model)).toBe(facts);
    expect(await codexProvider.listModels!(other)).toEqual([model]);
    expect(modelCatalogFacts("codex", model)?.contextTokens).toBe(95_000);
    expect(await codexProvider.listModels!(auth)).toEqual([model, fast]);
    expect(modelCatalogFacts("codex", model)?.contextTokens).toBe(258_400);
    resetReasoningKnowledge();
    await codexProvider.listModels!(auth);
    expect(modelCatalogFacts("codex", fast)?.canonicalModel).toBe(model);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("ping verifies the credential via /models", async () => {
    const fetchMock = vi.fn(async () => catalogResponse());
    vi.stubGlobal("fetch", fetchMock);
    await expect(codexProvider.ping({ apiKey: testKey() })).resolves.toBeUndefined();
    const call = fetchMock.mock.calls[0]!;
    expect(String(call[0])).toContain("/backend-api/codex/models");
  });

  it("ping throws an auth error without a key", async () => {
    await expect(codexProvider.ping({})).rejects.toThrow(/authentication required/i);
  });

  it("validates only well-formed encoded credentials", async () => {
    expect(codexProvider.validateKey(testKey())).toBe(true);
    expect(codexProvider.validateKey("garbage")).toBe(false);
    expect(codexProvider.validateKey("codex:!!!not-base64!!!")).toBe(false);
    expect(codexProvider.validateKey("workos:some-other-provider-token")).toBe(false);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompletionRequest, ReasoningEffort } from "../../src/types.js";
import { codexProvider, resetCodexModelCache } from "../../src/llm/codex.js";
import { CODEX_API_BASE_URL, encodeCodexKey } from "../../src/llm/codex-auth.js";
import { isReasoningUnsupported, markReasoningUnsupported, registerWireRejectionEfforts, resetReasoningKnowledge } from "../../src/llm/capabilities.js";
import { tryCompleteOnce } from "../../src/llm/routing/attempt-complete.js";
import { tryStreamOnce } from "../../src/llm/routing/attempt-stream.js";
import { resolveBuiltInProfile } from "../../src/llm/provider-profiles.js";
import { completeWithProvider, streamWithProvider } from "../../src/llm/router.js";
import { withSessionAffinity } from "../../src/llm/session-affinity.js";

vi.mock("../../src/store/keys.js", async (importActual) => ({
  ...await importActual<typeof import("../../src/store/keys.js")>(),
  getProviderKeys: async (provider: string) => ({
    keys: provider === "codex" ? [{ id: "fixture", value: auth.apiKey, createdAt: 0 }] : [],
    activeIndex: 0, source: "env" as const,
  }),
}));

const model = "gpt-6.1-sol";
const auth = { apiKey: encodeCodexKey({ accessToken: "fixture-token", accountId: "fixture-account" }) };
const supported: ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];
const modes = ["complete", "stream"] as const;
type Mode = typeof modes[number];
const output = [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] }];
let catalog: Record<string, unknown>;
let bodies: Record<string, unknown>[];
let response: (() => Response) | undefined;

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function request(effort: ReasoningEffort = "high"): CompletionRequest {
  return {
    provider: "codex", model, purpose: "agent",
    messages: [{ role: "user", content: "Review the evidence." }],
    thinking: { enabled: true, effort },
  };
}

function dispatch(mode: Mode, input = request(), singleDispatch = false) {
  return mode === "complete"
    ? tryCompleteOnce(codexProvider, "codex", input, input.model!, auth, "initial", undefined, singleDispatch)
    : tryStreamOnce(codexProvider, "codex", input, input.model!, auth, () => {}, undefined, "initial", singleDispatch);
}

beforeEach(async () => {
  resetCodexModelCache();
  resetReasoningKnowledge();
  catalog = {
    slug: model, supported_reasoning_levels: supported.map((effort) => ({ effort })),
    default_reasoning_level: "low", default_reasoning_summary: "none",
    supports_reasoning_summary_parameter: true,
    service_tiers: [{ id: "priority" }],
  };
  bodies = [];
  response = undefined;
  vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: RequestInit) => {
    if (String(url).includes("/models?")) return json({ models: [catalog] });
    expect(String(url)).toBe(`${CODEX_API_BASE_URL}/responses`);
    expect(init?.method).toBe("POST");
    bodies.push(JSON.parse(String(init?.body)));
    return response?.() ?? json({ status: "completed", output });
  }));
  await codexProvider.listModels!(auth);
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetCodexModelCache();
  resetReasoningKnowledge();
});

describe.each(modes)("ChatGPT %s effort on the HTTP wire", (mode) => {
  it("keeps high through the public router and HTTP transport", async () => {
    const options = { maxRetries: 0, allowProviderFallback: false, adoptFallback: false };
    const result = mode === "complete"
      ? await completeWithProvider(request(), options)
      : await streamWithProvider(request(), () => {}, options);
    expect(result.text).toBe("Done.");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.reasoning).toEqual({ effort: "high", summary: "auto" });
  });

  it("keeps Fast mode on the selected route with the same model, effort and cache identity", async () => {
    catalog.use_responses_lite = true;
    catalog.default_service_tier = "priority";
    resetCodexModelCache();
    const fastModel = `${model}-fast`;
    const options = { maxRetries: 0, allowProviderFallback: false, adoptFallback: false };
    const run = (input: CompletionRequest) => mode === "complete"
      ? completeWithProvider(input, options)
      : streamWithProvider(input, () => {}, options);
    const input = { ...request("max"), messages: [{ role: "system" as const, content: "Stable instructions" }, ...request().messages] };

    await withSessionAffinity("codex-fast-cache-fixture", async () => {
      expect((await run(input)).model).toBe(model);
      expect((await run({ ...input, model: fastModel })).model).toBe(fastModel);
    });

    expect(bodies).toHaveLength(2);
    const headers = vi.mocked(fetch).mock.calls
      .filter(([url]) => String(url).endsWith("/responses"))
      .map(([, init]) => new Headers(init?.headers));
    expect(headers.map((header) => header.get("x-codex-routing-hint"))).toEqual([
      `model=${model}`, `model=${model};tier=priority`,
    ]);
    expect(headers.map((header) => header.get("session-id"))).toEqual([
      "codex-fast-cache-fixture", "codex-fast-cache-fixture",
    ]);
    expect(bodies[0]).not.toHaveProperty("service_tier");
    const { service_tier, ...fastBody } = bodies[1]!;
    expect(service_tier).toBe("priority");
    expect(fastBody).toEqual(bodies[0]);
    expect(fastBody).toMatchObject({
      model,
      reasoning: { effort: "max", summary: "auto", context: "all_turns" },
      stream_options: { reasoning_summary_delivery: "sequential_cutoff" },
      prompt_cache_key: "codex-fast-cache-fixture",
    });
  });

  it("rejects an ineligible Fast alias before sending model input", async () => {
    catalog.service_tiers = [];
    resetCodexModelCache();
    await expect(dispatch(mode, { ...request(), model: `${model}-fast` })).rejects.toThrow("Fast mode is unavailable");
    expect(bodies).toHaveLength(0);
  });

  it("keeps an actual model ending in -fast intact without enabling priority", async () => {
    catalog.slug = "native-fast";
    catalog.supports_reasoning_summaries = false;
    delete catalog.supports_reasoning_summary_parameter;
    resetCodexModelCache();
    await dispatch(mode, { ...request(), model: "native-fast" });
    expect(bodies[0]).toMatchObject({ model: "native-fast", reasoning: { effort: "high" } });
    expect(bodies[0]).not.toHaveProperty("service_tier");
    expect(bodies[0]?.reasoning).not.toHaveProperty("summary");
  });

  it("keeps high through a public-router server retry", async () => {
    response = () => bodies.length === 1 ? new Response(JSON.stringify({ error: {
      message: "Server error while processing reasoning",
    } }), { status: 503, headers: { "content-type": "application/json", "retry-after": "0.001" } })
      : json({ status: "completed", output });
    const options = { maxRetries: 1, allowProviderFallback: false, adoptFallback: false };
    const result = mode === "complete"
      ? await completeWithProvider(request(), options)
      : await streamWithProvider(request(), () => {}, options);
    expect(result.text).toBe("Done.");
    expect(bodies.map((body) => body.reasoning)).toEqual([
      { effort: "high", summary: "auto" }, { effort: "high", summary: "auto" },
    ]);
  });

  it.each(supported)("serializes supported %s literally using the Responses schema", async (effort) => {
    expect((await dispatch(mode, request(effort))).text).toBe("Done.");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.reasoning).toEqual({ effort, summary: "auto" });
    expect(bodies[0]?.stream).toBe(true);
    expect(bodies[0]).not.toHaveProperty("reasoning_effort");
    expect(bodies[0]).not.toHaveProperty("thinking");
    expect(bodies[0]).not.toHaveProperty("temperature");
    expect(bodies[0]).not.toHaveProperty("max_output_tokens");
  });

  it.each([false, true])("keeps high for compaction with Responses Lite=%s", async (lite) => {
    catalog.use_responses_lite = lite;
    resetCodexModelCache();
    await codexProvider.listModels!(auth);
    expect((await dispatch(mode, { ...request(), purpose: "compaction" }, true)).text).toBe("Done.");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.reasoning).toEqual({ effort: "high", summary: "auto", ...(lite ? { context: "all_turns" } : {}) });
  });

  it("keeps high when the model rejects summary parameters in its catalog", async () => {
    catalog.supports_reasoning_summary_parameter = false;
    resetCodexModelCache();
    await codexProvider.listModels!(auth);
    await dispatch(mode);
    expect(bodies[0]?.reasoning).toEqual({ effort: "high" });
  });

  it("sends only the selected effort before discovering a new model's catalog", async () => {
    catalog.slug = "new-chatgpt-model";
    catalog.supported_reasoning_levels = supported;
    resetCodexModelCache();
    resetReasoningKnowledge();
    await dispatch(mode, { ...request(), model: "new-chatgpt-model" });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.model).toBe("new-chatgpt-model");
    expect(bodies[0]?.reasoning).toEqual({ effort: "high", summary: "auto" });
  });

  it("uses the current account catalog despite previously learned control rejections", async () => {
    markReasoningUnsupported("codex", model);
    registerWireRejectionEfforts("codex", model, ["low", "medium"]);
    await dispatch(mode);
    expect(bodies[0]?.reasoning).toEqual({ effort: "high", summary: "auto" });
  });

  it.each([
    { status: 400, message: "Unsupported parameter: reasoning.summary" },
    { status: 400, message: "Unknown parameter: reasoning" },
    { status: 422, message: "Invalid request body" },
    { status: 500, message: "Server error while processing reasoning" },
  ])("preserves high when a request fails: $status/$message", async ({ status, message }) => {
    response = () => bodies.length === 1 ? json({ error: { message } }, status) : json({ status: "completed", output });
    await expect(dispatch(mode)).rejects.toMatchObject({ status });
    expect(bodies).toHaveLength(1);
    expect(isReasoningUnsupported("codex", model)).toBe(false);
    await dispatch(mode);
    expect(bodies.map((body) => body.reasoning)).toEqual([
      { effort: "high", summary: "auto" }, { effort: "high", summary: "auto" },
    ]);
  });

  it("retains high after a single-dispatch compaction rejection", async () => {
    response = () => bodies.length === 1
      ? json({ error: { message: "Unsupported parameter: reasoning.summary" } }, 400)
      : json({ status: "completed", output });
    await expect(dispatch(mode, { ...request(), purpose: "compaction" }, true)).rejects.toMatchObject({ status: 400 });
    expect(isReasoningUnsupported("codex", model)).toBe(false);
    await dispatch(mode);
    expect(bodies.map((body) => body.reasoning)).toEqual([
      { effort: "high", summary: "auto" }, { effort: "high", summary: "auto" },
    ]);
  });

  it("retains high during recovery from rejected encrypted reasoning", async () => {
    response = () => bodies.length === 1 ? json({ error: {
      code: "invalid_encrypted_content", message: "Encrypted content could not be verified",
    } }, 400) : json({ status: "completed", output });
    await dispatch(mode);
    expect(bodies).toHaveLength(2);
    expect(bodies.map((body) => body.reasoning)).toEqual([
      { effort: "high", summary: "auto" }, { effort: "high", summary: "auto" },
    ]);
  });

  it("retains high when reasoning replay is still rejected", async () => {
    response = () => json({ error: { message: "Missing reasoning_content must be sent back" } }, 400);
    await expect(dispatch(mode)).rejects.toMatchObject({ status: 400 });
    expect(bodies).toHaveLength(2);
    expect(bodies.map((body) => body.reasoning)).toEqual([
      { effort: "high", summary: "auto" }, { effort: "high", summary: "auto" },
    ]);
  });
});

it("replays the original Responses items across a Standard to Fast model switch", async () => {
  const reply = { ...output[0], id: "msg_upstream" };
  const encrypted = { type: "reasoning", id: "rs_upstream", encrypted_content: "encrypted-reasoning" };
  response = () => json({ status: "completed", output: [encrypted, reply] });
  await withSessionAffinity("codex-fast-replay-fixture", async () => {
    const initial = request();
    const result = await codexProvider.complete(initial, auth);
    await codexProvider.complete({ ...initial, model: `${model}-fast`, messages: [
      ...initial.messages,
      { role: "assistant", content: result.text, responsesReplay: result.responsesReplay, reasoningArtifacts: result.reasoningArtifacts },
      { role: "user", content: "Continue" },
    ] }, auth);
  });
  expect(bodies[1]?.input).toEqual([...(bodies[0]?.input as unknown[]), encrypted, reply, {
    type: "message", role: "user", content: [{ type: "input_text", text: "Continue" }],
  }]);
  expect(bodies[1]?.prompt_cache_key).toBe(bodies[0]?.prompt_cache_key);
});

it("declares the same nested reasoning dialect used on the Codex wire", () => {
  expect(resolveBuiltInProfile({ provider: "codex", model }).reasoning.control.dialect).toBe("openai-nested-reasoning");
});

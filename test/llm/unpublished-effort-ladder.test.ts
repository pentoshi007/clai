import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearModelCatalogFacts,
  isReasoningUnsupported,
  reloadLearnedCapabilities,
  resetReasoningKnowledge,
} from "../../src/llm/capabilities.js";
import { invalidateCustomProviderCache } from "../../src/llm/custom-providers.js";
import { gateways } from "../../src/llm/gateways/registry.js";
import { lowestReasoningPreference } from "../../src/llm/lowest-reasoning.js";
import { invalidateModelLists } from "../../src/llm/model-list-cache.js";
import { completeWithProvider } from "../../src/llm/router.js";
import { getProvider } from "../../src/llm/routing/provider-selection.js";
import { withSessionAffinity } from "../../src/llm/session-affinity.js";
import { PREFLIGHT_MAX_TOKENS, resetEffortPreflightForTesting } from "../../src/llm/wire/effort-preflight.js";
import { addCustomProvider, removeCustomProvider } from "../../src/store/config.js";
import type { ProviderId, ReasoningEffort, ReasoningPreference } from "../../src/types.js";
import { reasoningOptionValues } from "../../src/ui-core/commands/pickers/search-reasoning.js";
import { composerEffortLabel } from "../../src/ui-core/composer/composer-meta.js";

const KEY = "fw_ladder_fixture_key";
const NEXUS = "fireworks-nexus";
const NEXUS_MODELS = ["glm-5p3", "kimi-k3", "deepseek-v4p1-flash", "qwen3p8-max", "minimax-m3", "deepseek-v4-pro"];
const messages = [{ role: "user" as const, content: "hi" }];
const off: ReasoningPreference = { enabled: false, effort: "max" };
const at = (effort: ReasoningEffort): ReasoningPreference => ({ enabled: true, effort });

const nexusCatalog = {
  object: "list",
  data: NEXUS_MODELS.map((name) => ({
    id: `accounts/fireworks/models/${name}`, object: "model", serverless_mode: "standard",
    context_length: 1048576, use_cases: ["coding"], input_modalities: ["text"], output_modalities: ["text"],
  })),
};

function transport(catalog: unknown, refused: readonly string[] = []) {
  const wire = { refused, sent: [] as string[], headers: {} as Record<string, string>, body: {} as Record<string, unknown> };
  vi.stubEnv(gateways[NEXUS].envVar, KEY);
  vi.stubEnv(gateways.openkodo.envVar, KEY);
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).includes("/models")) return Response.json(catalog);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const effort = String(body.reasoning_effort ?? "-");
    wire.sent.push(body.max_tokens === PREFLIGHT_MAX_TOKENS ? `probe:${effort}` : effort);
    wire.headers = Object.fromEntries(new Headers(init?.headers));
    wire.body = body;
    if (wire.refused.includes(effort)) {
      return Response.json({ error: { message: "Invalid request. Check the request parameters." } }, { status: 400 });
    }
    return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
  });
  return wire;
}

async function turn(wire: ReturnType<typeof transport>, provider: ProviderId, model: string, thinking: ReasoningPreference) {
  const before = wire.sent.length;
  await completeWithProvider({ provider, model, messages, purpose: "turn", thinking });
  return wire.sent.slice(before);
}

async function child(wire: ReturnType<typeof transport>, model: string, thinking: () => ReasoningPreference) {
  const before = wire.sent.length;
  await withSessionAffinity(`ladder:subagent:${before}`, () =>
    completeWithProvider({ provider: NEXUS, model, messages, thinking: thinking() }));
  return wire.sent.slice(before);
}

const listNexus = () => getProvider(NEXUS).listModels({ apiKey: KEY });

async function restart() {
  resetEffortPreflightForTesting();
  resetReasoningKnowledge();
  reloadLearnedCapabilities();
  invalidateModelLists();
  await listNexus();
}

afterEach(() => {
  resetEffortPreflightForTesting();
  resetReasoningKnowledge();
  invalidateModelLists();
  clearModelCatalogFacts();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("effort ladder for catalogs without effort metadata", () => {
  it("probes max once, keeps it and sends the Nexus cache headers", async () => {
    const wire = transport(nexusCatalog);
    await listNexus();
    expect(reasoningOptionValues(NEXUS, "glm-5p3")).toEqual(["off", "low", "medium", "high", "xhigh", "max"]);
    expect(await turn(wire, NEXUS, "glm-5p3", at("max"))).toEqual(["probe:max", "max"]);
    expect(wire.body.prompt_cache_key).toBeTruthy();
    expect(wire.headers["x-session-affinity"]).toBe(wire.body.prompt_cache_key);
    expect(wire.headers["x-prompt-cache-isolation-key"]).toBe(wire.body.prompt_cache_isolation_key);
    expect(await turn(wire, NEXUS, "glm-5p3", at("max"))).toEqual(["max"]);
  });

  it("climbs down to the highest accepted level and keeps refusals across a restart", async () => {
    const wire = transport(nexusCatalog, ["max", "xhigh"]);
    await listNexus();
    expect(await turn(wire, NEXUS, "kimi-k3", at("max"))).toEqual(["probe:max", "probe:xhigh", "probe:high", "high"]);
    expect(reasoningOptionValues(NEXUS, "kimi-k3")).toEqual(["off", "low", "medium", "high"]);
    await restart();
    expect(await turn(wire, NEXUS, "kimi-k3", at("max"))).toEqual(["high"]);
  });

  it("checks a lower pick itself instead of raising it to the verified maximum", async () => {
    const wire = transport(nexusCatalog);
    await listNexus();
    await turn(wire, NEXUS, "deepseek-v4p1-flash", at("max"));
    expect(composerEffortLabel(NEXUS, "deepseek-v4p1-flash", at("low"))).toBe("low");
    expect(await turn(wire, NEXUS, "deepseek-v4p1-flash", at("low"))).toEqual(["probe:low", "low"]);
    await restart();
    expect(await turn(wire, NEXUS, "deepseek-v4p1-flash", at("low"))).toEqual(["low"]);
  });

  it("turns reasoning off with none and leaves reasoning supported when none is refused", async () => {
    const wire = transport(nexusCatalog);
    await listNexus();
    expect(await turn(wire, NEXUS, "qwen3p8-max", off)).toEqual(["probe:none", "none"]);
    wire.refused = ["none"];
    expect(await turn(wire, NEXUS, "minimax-m3", off)).toEqual(["probe:none", "-"]);
    expect(isReasoningUnsupported(NEXUS, "minimax-m3")).toBe(false);
    expect(await turn(wire, NEXUS, "minimax-m3", at("high"))).toEqual(["probe:high", "high"]);
  });

  it("searches the floor for research subagents only", async () => {
    const wire = transport(nexusCatalog);
    await listNexus();
    await turn(wire, NEXUS, "deepseek-v4-pro", at("max"));
    expect(await child(wire, "deepseek-v4-pro", () => at("max"))).toEqual(["max"]);
    const research = () => lowestReasoningPreference(NEXUS, "deepseek-v4-pro");
    expect(await child(wire, "deepseek-v4-pro", research)).toEqual(["probe:none", "none"]);
  });
});

describe("effort ladder on other live providers without effort metadata", () => {
  it("runs the ladder for another gateway that publishes no efforts", async () => {
    const wire = transport({ data: [{ id: "reasoner-gateway" }] }, ["max"]);
    await getProvider("openkodo").listModels({ apiKey: KEY });
    expect(await turn(wire, "openkodo", "reasoner-gateway", at("max"))).toEqual(["probe:max", "probe:xhigh", "xhigh"]);
  });

  it("runs the ladder for a custom provider with a live catalog", async () => {
    const provider = "ladder-custom" as ProviderId;
    addCustomProvider({
      id: provider, api: "chat-completions", baseUrl: "https://ladder.example/v1", displayName: "Ladder",
      defaultModel: "reasoner-custom", profile: { authType: "none-keyless" },
    });
    try {
      const wire = transport({ data: [{ id: "reasoner-custom" }] });
      expect(await turn(wire, provider, "reasoner-custom", at("max"))).toEqual(["probe:max", "max"]);
    } finally {
      removeCustomProvider(provider);
      invalidateCustomProviderCache(provider);
    }
  });
});

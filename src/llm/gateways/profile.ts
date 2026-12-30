import { catalogEffortList, type CatalogFacts } from "../catalog-facts.js";
import type { ProviderProfileLayer } from "../provider-profile.js";
import { ANTHROPIC_STREAM_TERMINAL, CHAT_COMPLETIONS_STREAM_TERMINAL, META_STREAM_TERMINAL } from "../stream-terminal.js";
import { gatewayEnvPrefix, gateways, type GatewayId, type GatewayWire } from "./registry.js";
import { gatewayWire } from "./routes.js";

export const compatibleProtocols = {
  "chat-completions": {
    control: "openai-effort",
    systemPolicy: "single-leading",
    outputShapes: ["reasoning-content", "reasoning-field", "structured-details"],
    terminal: CHAT_COMPLETIONS_STREAM_TERMINAL,
    usage: {
      cachedInput: ["usage.prompt_tokens_details.cached_tokens", "usage.prompt_cache_hit_tokens"],
      cacheWrite: ["usage.prompt_tokens_details.cache_write_tokens", "usage.cache_creation_input_tokens"],
      reasoningOutput: ["usage.completion_tokens_details.reasoning_tokens"],
    },
  },
  responses: {
    control: "openai-nested-reasoning",
    systemPolicy: "developer-fallback",
    outputShapes: ["encrypted-reasoning-items", "reasoning-content"],
    terminal: META_STREAM_TERMINAL,
    usage: {
      cachedInput: ["usage.input_tokens_details.cached_tokens"],
      cacheWrite: ["usage.input_tokens_details.cache_write_tokens"],
      reasoningOutput: ["usage.output_tokens_details.reasoning_tokens"],
    },
  },
  "anthropic-messages": {
    control: "anthropic-thinking",
    systemPolicy: "provider-system-field",
    outputShapes: ["signed-thinking-block"],
    terminal: ANTHROPIC_STREAM_TERMINAL,
    usage: { cachedInput: ["usage.cache_read_input_tokens"], cacheWrite: ["usage.cache_creation_input_tokens"] },
  },
} as const;

export function acceptsCacheKey(id: GatewayId, wire: GatewayWire, facts?: CatalogFacts): boolean {
  if (wire === "anthropic-messages") return false;
  if (wire === "responses") return id !== "tarka";
  return id === "routerplus" || id === "fireworks-nexus" || facts?.acceptedParameters?.includes("prompt_cache_key") === true;
}

function cachePolicy(id: GatewayId, wire: GatewayWire, facts?: CatalogFacts): ProviderProfileLayer["cache"] {
  if (wire === "anthropic-messages") {
    return { kind: "explicit-breakpoint", cacheAffectingFields: ["system", "messages", "tools", "cache_control", "output_config"] };
  }
  const fields = wire === "responses"
    ? ["instructions", "input", "tools", "reasoning.effort"]
    : ["messages", "tools", "tool_choice", "reasoning_effort"];
  if (acceptsCacheKey(id, wire, facts)) fields.push("prompt_cache_key");
  if (id === "fireworks-nexus" && wire === "chat-completions") fields.push("prompt_cache_isolation_key");
  return { kind: "automatic-prefix", cacheAffectingFields: fields };
}

function gatewayControl(
  dialect: (typeof compatibleProtocols)[GatewayWire]["control"],
  published: CatalogFacts["reasoning"],
  efforts: readonly string[],
  evidence: ProviderProfileLayer["evidence"],
) {
  const probeable = published?.supported !== false && !Array.isArray(published?.supportedEfforts);
  return efforts.length || probeable
    ? { dialect, status: "supported" as const, evidence }
    : { dialect: "none" as const, status: "unsupported" as const, evidence };
}

export function gatewayProfile(id: GatewayId, model: string, facts?: CatalogFacts): ProviderProfileLayer {
  const wire = gatewayWire(id, model, facts);
  const protocol = compatibleProtocols[wire];
  const published = facts?.reasoning;
  const efforts = published?.supported === false ? [] : catalogEffortList(published?.supportedEfforts) ?? [];
  const evidence: ProviderProfileLayer["evidence"] = {
    source: facts ? "catalog" : "builtin",
    confidence: "high",
    detail: gateways[id].docs,
  };
  return {
    evidence,
    transport: {
      authType: "bearer",
      keyEnv: gateways[id].envVar,
      baseUrlEnv: `${gatewayEnvPrefix(id)}_BASE_URL`,
      systemPolicy: protocol.systemPolicy,
    },
    capabilities: {
      tools: facts?.tools === false ? "unsupported" : "supported",
      images: facts?.vision === undefined ? "unknown" : facts.vision ? "supported" : "unsupported",
      streamOptions: wire === "chat-completions" ? "supported" : "unsupported",
    },
    reasoning: {
      generation: published?.supported === false ? "none" : published?.mandatory ? "mandatory" : "optional",
      control: gatewayControl(protocol.control, published, efforts, evidence),
      acceptedEfforts: efforts,
      disable: efforts.includes("none") ? "supported" : "unsupported",
      disableForm: efforts.includes("none") ? "effort-none" : "none-documented",
      outputShapes: protocol.outputShapes,
      replayScope: wire === "anthropic-messages" ? "tool-turn" : "all-history",
      finalTurnPreservation: wire === "chat-completions" ? "required" : "supported",
    },
    terminal: protocol.terminal,
    cache: cachePolicy(id, wire, facts),
    usage: protocol.usage,
  };
}

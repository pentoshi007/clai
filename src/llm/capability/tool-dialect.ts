import { isGateway, mapGateways } from "../gateways/registry.js";
import { gatewayWire } from "../gateways/routes.js";
import { getConfig } from "../../store/config.js";
import { customDefinitionFor } from "../custom-profile-resolver.js";
import type { ProviderId } from "../../types.js";
import { isTextOnlyModel } from "../tool-protocol.js";
import type { ToolCallingMode, ToolDialect } from "../tool-protocol.js";
import { catalogFactsByRoute, reasoningKey } from "./state.js";
import { scopedModelCatalogFacts } from "../catalog-context.js";

const providerToolDialect: Record<ProviderId, ToolDialect> = {
  free: "openai",
  freebuff: "openai",
  openai: "openai",
  openrouter: "openai",
  nvidia: "openai",
  agentrouter: "openai",
  constellation: "openai",
  bynara: "openai",
  "qwen-cloud": "openai",
  modal: "openai",
  lightning: "openai",
  tokenrouter: "openai",
  meta: "openai",
  fireworks: "openai",
  hetzner: "openai",
  orcarouter: "openai",
  "merge-gateway": "openai",
  explabs: "openai",
  vercel: "openai",
  anthropic: "anthropic",
  grok: "openai",
  mistral: "openai",
  hinoki: "openai",
  river: "openai",
  sarvam: "openai",
  "aws-mantle": "openai",
  gemini: "gemini",
  ollama: "ollama",
  deepseek: "openai",
  kimi: "openai",
  mimo: "openai",
  glm: "openai",
  minimax: "openai",
  cline: "openai",
  codex: "openai",
  copilot: "openai",
  kiro: "openai",
  omnirush: "openai",
  tokenharbor: "openai",
  qoder: "openai",
  supergrok: "openai",
  refuseless: "openai",
  unrestricted: "openai",
  unaligned: "openai",
  respan: "openai",
  silkcompute: "openai",
  subq: "openai",
  antigravity: "gemini",
  "opencode-go": "openai",
  ...mapGateways(() => "openai" as const),
};

const nativeToolsDenylist: RegExp[] = [
  /embed/i,
  /embedding/i,
  /whisper/i,
  /tts/i,
  /dall-e/i,
  /moderation/i,
  /text-embedding/i,
];

const ollamaToolFamilies: RegExp[] = [
  /llama3\.1/i,
  /llama3\.2/i,
  /llama3\.3/i,
  /llama-?4/i,
  /qwen/i,
  /mistral/i,
  /command-r/i,
  /firefunction/i,
  /tool/i,
  /nemotron/i,
  /deepseek/i,
  /gpt-oss/i,
  /gemma3/i,
];

function isAwsMantleAnthropicModel(model: string): boolean {
  return /(?:^|[./-])(?:anthropic|claude)(?:[./-]|$)/i.test(model);
}

export function resolveToolDialect(
  provider: ProviderId,
  model: string,
  toolCalling?: ToolCallingMode,
): ToolDialect {
  const mode = toolCalling ?? getConfig().toolCalling ?? "auto";
  if (mode === "text") return "none";
  if (isTextOnlyModel(provider, model)) return "none";
  if (nativeToolsDenylist.some((re) => re.test(model))) return "none";
  const scope = scopedModelCatalogFacts(provider);
  const facts = scope
    ? scope.get(model.trim().toLowerCase())
    : catalogFactsByRoute.get(reasoningKey(provider, model));
  if (facts?.tools === false) return "none";
  if (
    provider === "openrouter" &&
    facts?.acceptedParameters !== undefined &&
    !facts.acceptedParameters.includes("tools")
  ) {
    return "none";
  }

  if (provider === "aws-mantle") {
    return isAwsMantleAnthropicModel(model) ? "anthropic" : "openai";
  }

  if (isGateway(provider)) {
    return gatewayWire(provider, model, facts) === "anthropic-messages" ? "anthropic" : "openai";
  }

  if (provider === "opencode-go") {
    const wire = facts?.wireApi ?? "chat-completions";
    return wire === "anthropic-messages"
      ? "anthropic"
      : wire === "gemini-generate-content"
        ? "gemini"
        : "openai";
  }

  if (provider === "ollama") {
    if (mode === "native") return "ollama";
    if (ollamaToolFamilies.some((re) => re.test(model))) return "ollama";
    return "none";
  }

  if (providerToolDialect[provider] === undefined) {
    const def = customDefinitionFor(provider);
    if (!def || def.profile?.tools === "unsupported") return "none";
    if (!def.api && !facts?.tools && def.profile?.tools !== "supported") return "none";
    return def.api === "anthropic-messages" ? "anthropic" : "openai";
  }

  return providerToolDialect[provider] ?? "none";
}

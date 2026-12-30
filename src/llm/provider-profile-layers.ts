import type { ProviderId } from "../types.js";
import { constellationProfile } from "./constellation-profile.js";
import { hinokiProfile } from "./hinoki-profile.js";
import { classifyBynaraModel, classifyNvidiaModel } from "./model-families.js";
import { CHAT_COMPLETIONS_TERMINAL_PROOFS } from "./provider-profile.js";
import { SUBQ_RESPONSES_DOC } from "./subq-models.js";
import type {
  CachePolicySpec,
  ProfileEvidence,
  ProfileTriState,
  ProviderProfileLayer,
  UsageAliasSpec,
} from "./provider-profile.js";

export const codeFact = (detail?: string): ProfileEvidence => ({
  source: "builtin",
  confidence: "exact",
  ...(detail ? { detail } : {}),
});

export const providerDoc = (detail: string): ProfileEvidence => ({
  source: "builtin",
  confidence: "high",
  detail,
});

export const viaGateway = (detail: string): ProfileEvidence => ({
  source: "builtin",
  confidence: "inferred",
  detail,
});

const CATALOG_GATEWAY_CACHED_INPUT = [
  "usage.prompt_tokens_details.cached_tokens",
] as const;

function catalogGatewayLayer(input: {
  readonly doc: string;
  readonly keyEnv: string;
  readonly baseUrlEnv: string;
  readonly streamOptions: ProfileTriState;
  readonly cache: Pick<CachePolicySpec, "kind" | "affinityField">;
  readonly usage?: Partial<UsageAliasSpec> | undefined;
  readonly reasoning?: NonNullable<ProviderProfileLayer["reasoning"]> | undefined;
}): ProviderProfileLayer {
  const evidence = providerDoc(input.doc);
  return {
    evidence,
    transport: {
      authType: "bearer",
      keyEnv: input.keyEnv,
      baseUrlEnv: input.baseUrlEnv,
      systemPolicy: "single-leading",
    },
    capabilities: {
      tools: "supported",
      images: "unknown",
      streamOptions: input.streamOptions,
    },
    reasoning: input.reasoning ?? {
      control: { dialect: "openai-effort", status: "supported", evidence },
      outputShapes: ["reasoning-content", "reasoning-field"],
    },
    cache: {
      ...input.cache,
      cacheAffectingFields: [
        "model",
        "messages",
        "tools",
        "tool_choice",
        "reasoning_effort",
        ...(input.cache.affinityField ? [input.cache.affinityField] : []),
      ],
    },
    usage: {
      cachedInput: CATALOG_GATEWAY_CACHED_INPUT,
      reasoningOutput: ["usage.completion_tokens_details.reasoning_tokens"],
      ...input.usage,
    },
    terminal: {
      proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS,
      naturalEofAccepted: false,
    },
  };
}

function noneDisablesReasoning(
  doc: string,
): NonNullable<ProviderProfileLayer["reasoning"]> {
  return {
    control: {
      dialect: "openai-effort",
      status: "supported",
      evidence: providerDoc(doc),
    },
    disable: "supported",
    disableForm: "effort-none",
    outputShapes: ["reasoning-content"],
    replayScope: "tool-turn",
    finalTurnPreservation: "unsupported",
  };
}

const grokResponsesLayer: ProviderProfileLayer = {
  evidence: providerDoc("https://docs.grok.com/developers/model-capabilities/text/reasoning"),
  capabilities: { tools: "supported", structuredOutput: "supported" },
  reasoning: {
    control: {
      dialect: "openai-nested-reasoning",
      status: "supported",
      evidence: providerDoc("https://docs.grok.com/developers/model-capabilities/text/reasoning"),
    },
    disableForm: "effort-none",
    outputShapes: ["encrypted-reasoning-items"],
    replayScope: "all-history",
    finalTurnPreservation: "supported",
  },
  cache: {
    kind: "automatic-prefix",
    affinityField: "prompt_cache_key",
    cacheAffectingFields: ["model", "input", "tools", "tool_choice", "parallel_tool_calls", "reasoning.effort", "prompt_cache_key"],
  },
  usage: {
    cachedInput: ["usage.input_tokens_details.cached_tokens"],
    reasoningOutput: ["usage.output_tokens_details.reasoning_tokens"],
  },
  terminal: { proofs: ["response-completed", "response-incomplete"], naturalEofAccepted: false },
};

export const FAMILY_LAYERS: Partial<Record<ProviderId, ProviderProfileLayer>> = {
  hinoki: hinokiProfile,
  constellation: constellationProfile,
  river: {
    evidence: providerDoc("https://docs.river.ai/guides/inference/"),
    transport: {
      authType: "bearer",
      keyEnv: "RIVER_API_KEY",
      baseUrlEnv: "RIVER_BASE_URL",
      systemPolicy: "single-leading",
    },
    capabilities: { streamOptions: "unsupported", structuredOutput: "supported" },
    reasoning: {
      replayScope: "tool-turn",
      finalTurnPreservation: "unsupported",
      outputShapes: ["reasoning-content"],
    },
    cache: {
      kind: "automatic-prefix",
      affinityField: "prompt_cache_key",
      cacheAffectingFields: ["messages", "tools", "tool_choice", "reasoning_effort", "prompt_cache_key"],
    },
    usage: {
      cachedInput: ["usage.prompt_tokens_details.cached_tokens"],
      reasoningOutput: ["usage.completion_tokens_details.reasoning_tokens"],
    },
    terminal: { proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS, naturalEofAccepted: false },
  },
  mistral: {
    evidence: providerDoc("https://docs.mistral.ai/api/endpoint/chat"),
    transport: {
      authType: "bearer",
      keyEnv: "MISTRAL_API_KEY",
      baseUrlEnv: "MISTRAL_BASE_URL",
      systemPolicy: "single-leading",
    },
    capabilities: { streamOptions: "unsupported", structuredOutput: "supported" },
    reasoning: {
      replayScope: "all-history",
      finalTurnPreservation: "required",
      outputShapes: ["structured-details"],
    },
    cache: {
      kind: "affinity-key",
      affinityField: "prompt_cache_key",
      cacheAffectingFields: ["messages", "tools", "reasoning_effort"],
    },
    usage: {
      cachedInput: ["usage.prompt_tokens_details.cached_tokens"],
      reasoningOutput: ["usage.completion_tokens_details.reasoning_tokens"],
    },
    terminal: { proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS, naturalEofAccepted: false },
  },
  anthropic: {
    evidence: providerDoc("anthropic-messages"),
    transport: { authType: "native", systemPolicy: "provider-system-field" },
    capabilities: {
      tools: "supported",
      images: "supported",
      streamOptions: "unsupported",
    },
    reasoning: {
      control: {
        dialect: "anthropic-thinking",
        status: "supported",
        evidence: providerDoc("anthropic-thinking"),
      },
      acceptedEfforts: ["low", "medium", "high"],
      disable: "supported",
      disableForm: "omit-control",
      outputShapes: ["signed-thinking-block"],
      replayScope: "tool-turn",
      finalTurnPreservation: "unsupported",
    },
    cache: {
      kind: "explicit-breakpoint",
      affinityField: "cache_control",
      cacheAffectingFields: ["system", "messages", "tools", "cache_control"],
    },
    usage: {
      cachedInput: ["usage.cache_read_input_tokens"],
      cacheWrite: ["usage.cache_creation_input_tokens"],
    },
    terminal: { proofs: ["message-stop"], naturalEofAccepted: false },
  },
  gemini: {
    evidence: providerDoc("gemini-generate-content"),
    transport: { authType: "native", systemPolicy: "provider-system-field" },
    capabilities: { tools: "supported", images: "supported" },
    reasoning: {
      control: {
        dialect: "gemini-thinking-config",
        status: "supported",
        evidence: providerDoc("gemini-thinking-config"),
      },
      disable: "supported",
      disableForm: "thinking-budget-zero",
      outputShapes: ["thought-signature"],
      replayScope: "tool-turn",
      finalTurnPreservation: "supported",
    },
    cache: {
      kind: "explicit-breakpoint",
      cacheAffectingFields: ["systemInstruction", "contents", "tools", "cachedContent"],
    },
    usage: {
      cachedInput: ["usageMetadata.cachedContentTokenCount"],
      reasoningOutput: ["usageMetadata.thoughtsTokenCount"],
    },
    terminal: { proofs: ["finish-reason"], naturalEofAccepted: false },
  },
  antigravity: {
    evidence: codeFact("antigravity-v1internal"),
    transport: { authType: "native", systemPolicy: "provider-system-field" },
    capabilities: { tools: "supported", images: "supported" },
    reasoning: {
      generation: "mandatory",
      generationEvidence: codeFact("antigravity-google-models"),
      control: {
        dialect: "gemini-thinking-config",
        status: "supported",
        evidence: codeFact("antigravity-thinking-level"),
      },
      disable: "unsupported",
      disableForm: "none-documented",
      outputShapes: ["thought-signature"],
      replayScope: "tool-turn",
      finalTurnPreservation: "supported",
    },
    cache: {
      kind: "explicit-breakpoint",
      cacheAffectingFields: ["systemInstruction", "contents", "tools", "cachedContent"],
    },
    usage: {
      cachedInput: ["usageMetadata.cachedContentTokenCount"],
      reasoningOutput: ["usageMetadata.thoughtsTokenCount"],
    },
    terminal: { proofs: ["finish-reason"], naturalEofAccepted: false },
  },
  meta: {
    evidence: providerDoc("meta-responses"),
    transport: { authType: "native", systemPolicy: "provider-system-field" },
    capabilities: { tools: "supported" },
    reasoning: {
      generation: "mandatory",
      generationEvidence: providerDoc("meta-mandatory-reasoning"),
      control: {
        dialect: "meta-reasoning-effort",
        status: "supported",
        evidence: providerDoc("meta-reasoning-effort"),
      },
      disable: "unsupported",
      outputShapes: ["encrypted-reasoning-items"],
      replayScope: "tool-turn",
      finalTurnPreservation: "unsupported",
    },
    outputBudget: {
      sharedReasoningCap: true,
      visibleAnswerReserveTokens: 2048,
      mandatoryReasoningReserveTokens: 2048,
    },
    cache: {
      kind: "automatic-prefix",
      affinityField: "prompt_cache_key",
      cacheAffectingFields: [
        "input",
        "tools",
        "instructions",
        "prompt_cache_key",
        "prompt_cache_retention",
      ],
    },
    usage: {
      cachedInput: ["usage.input_tokens_details.cached_tokens"],
      cacheWrite: ["usage.cache_creation_input_tokens"],
      uncachedInput: ["usage.prompt_cache_miss_tokens"],
    },
    terminal: {
      proofs: ["response-completed", "response-incomplete"],
      naturalEofAccepted: false,
    },
  },
  ollama: {
    evidence: codeFact("ollama-chat"),
    transport: { authType: "none-keyless", systemPolicy: "single-leading" },
    capabilities: { tools: "unknown", images: "unknown" },
    reasoning: {
      control: {
        dialect: "ollama-think",
        status: "unknown",
        evidence: codeFact("think-is-model-scoped"),
      },
      outputShapes: ["ollama-thinking"],
      replayScope: "none",
    },
    terminal: { proofs: ["done-true"], naturalEofAccepted: false },
  },
  openai: {
    evidence: providerDoc("openai-chat-completions"),
    transport: { authType: "bearer", systemPolicy: "developer-fallback" },
    capabilities: {
      tools: "supported",
      images: "supported",
      structuredOutput: "supported",
      streamOptions: "supported",
    },
    reasoning: {
      generation: "optional",
      control: {
        dialect: "openai-effort",
        status: "supported",
        evidence: providerDoc("openai-reasoning-effort"),
      },
      acceptedEfforts: ["minimal", "low", "medium", "high"],
      disable: "supported",
      disableForm: "omit-control",
      replayScope: "none",
      finalTurnPreservation: "unsupported",
    },
    cache: {
      kind: "automatic-prefix",
      cacheAffectingFields: ["messages", "tools", "tool_choice", "images"],
    },
    usage: {
      cachedInput: ["usage.prompt_tokens_details.cached_tokens"],
      reasoningOutput: ["usage.completion_tokens_details.reasoning_tokens"],
    },
    terminal: {
      proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS,
      naturalEofAccepted: false,
    },
  },
  openrouter: {
    evidence: providerDoc("openrouter-reasoning"),
    capabilities: { tools: "supported", images: "unknown" },
    reasoning: {
      control: {
        dialect: "openai-nested-reasoning",
        status: "supported",
        evidence: providerDoc("openrouter-reasoning"),
      },
      acceptedEfforts: ["low", "medium", "high"],
      outputShapes: ["reasoning-content", "structured-details"],
      replayScope: "tool-turn",
      replayOptIn: "openrouter-reasoning-context",
    },
    cache: {
      kind: "affinity-key",
      affinityField: "session_id",
      cacheAffectingFields: [
        "messages",
        "tools",
        "tool_choice",
        "reasoning",
        "session_id",
      ],
    },
    usage: {
      cachedInput: ["usage.prompt_tokens_details.cached_tokens"],
      cacheWrite: ["usage.prompt_tokens_details.cache_write_tokens"],
      reasoningOutput: ["usage.completion_tokens_details.reasoning_tokens"],
    },
    terminal: {
      proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS,
      naturalEofAccepted: false,
    },
  },
  cline: {
    evidence: codeFact("cline-openai-compatible"),
    transport: { authType: "bearer", systemPolicy: "single-leading" },
    capabilities: { tools: "supported", images: "supported" },
    reasoning: {
      control: {
        dialect: "openai-nested-reasoning",
        status: "supported",
        evidence: codeFact("cline-openrouter-style-reasoning"),
      },
      outputShapes: ["reasoning-content", "structured-details"],
      replayScope: "tool-turn",
    },
    cache: {
      kind: "automatic-prefix",
      cacheAffectingFields: [
        "messages",
        "tools",
        "tool_choice",
        "reasoning",
        "cache_control",
      ],
    },
    usage: {
      cachedInput: [
        "usage.prompt_tokens_details.cached_tokens",
        "usage.prompt_cache_hit_tokens",
        "usage.input_tokens_details.cached_tokens",
      ],
      cacheWrite: [
        "usage.prompt_tokens_details.cache_write_tokens",
        "usage.cache_creation_input_tokens",
      ],
      reasoningOutput: [
        "usage.completion_tokens_details.reasoning_tokens",
        "usage.output_tokens_details.reasoning_tokens",
      ],
    },
    terminal: {
      proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS,
      naturalEofAccepted: false,
    },
  },
  freebuff: {
    evidence: viaGateway("codebuff-openrouter-reasoning"),
    reasoning: {
      control: {
        dialect: "openai-nested-reasoning",
        status: "supported",
        evidence: viaGateway("codebuff-openrouter-reasoning"),
      },
    },
  },
  nvidia: {
    evidence: codeFact("nvidia-nim"),
    capabilities: { tools: "supported" },
    reasoning: {
      control: {
        dialect: "chat-template-thinking",
        status: "unknown",
        evidence: codeFact("nvidia-model-families"),
      },
      outputShapes: ["reasoning-content"],
    },
    terminal: {
      proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS,
      naturalEofAccepted: false,
    },
  },
  agentrouter: {
    evidence: codeFact("agentrouter-live-verified-2026-07"),
    capabilities: { tools: "supported" },
    reasoning: {
      control: {
        dialect: "openai-effort",
        status: "unknown",
        evidence: codeFact("agentrouter-family-dependent"),
      },
      outputShapes: ["reasoning-content"],
    },
    cache: {
      kind: "automatic-prefix",
      cacheAffectingFields: [
        "messages",
        "tools",
        "tool_choice",
        "thinking",
        "reasoning_effort",
      ],
    },
    usage: {
      cachedInput: [
        "usage.prompt_tokens_details.cached_tokens",
        "usage.prompt_cache_hit_tokens",
        "usage.input_tokens_details.cached_tokens",
      ],
      reasoningOutput: [
        "usage.completion_tokens_details.reasoning_tokens",
        "usage.output_tokens_details.reasoning_tokens",
      ],
    },
    terminal: {
      proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS,
      naturalEofAccepted: false,
    },
  },
  bynara: {
    evidence: codeFact("bynara-route"),
    capabilities: { tools: "supported" },
    reasoning: {
      control: {
        dialect: "openai-effort",
        status: "unknown",
        evidence: codeFact("bynara-model-families"),
      },
      outputShapes: ["reasoning-content"],
    },
    terminal: {
      proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS,
      naturalEofAccepted: false,
    },
  },
  "qwen-cloud": {
    evidence: providerDoc("alibaba-model-studio"),
    transport: { authType: "bearer", systemPolicy: "single-leading" },
    capabilities: { tools: "supported", images: "unknown" },
    reasoning: {
      control: {
        dialect: "qwen-enable-thinking",
        status: "supported",
        evidence: providerDoc("alibaba-enable-thinking"),
      },
      disable: "supported",
      disableForm: "enable-thinking-false",
      outputShapes: ["reasoning-content"],
      replayScope: "configurable",
      finalTurnPreservation: "supported",
    },
    terminal: {
      proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS,
      naturalEofAccepted: false,
    },
  },
  modal: {
    evidence: providerDoc("modal-proxy-auth"),
    transport: { authType: "proxy-headers", systemPolicy: "single-leading" },
    capabilities: { tools: "unknown", images: "unknown" },
    reasoning: {
      control: {
        dialect: "modal-advertised-effort",
        status: "unknown",
        evidence: providerDoc("modal-deployment-owned"),
      },
      outputShapes: ["reasoning-content"],
    },
    cache: { kind: "unknown", cacheAffectingFields: [] },
  },
  lightning: {
    evidence: codeFact("lightning-catalog"),
    capabilities: { tools: "supported", images: "unknown" },
    reasoning: {
      control: {
        dialect: "openai-effort",
        status: "unknown",
        evidence: codeFact("lightning-catalog-scoped"),
      },
      outputShapes: ["reasoning-content"],
    },
    terminal: {
      proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS,
      naturalEofAccepted: false,
    },
  },
  tokenrouter: {
    evidence: codeFact("tokenrouter-live-probe"),
    capabilities: { tools: "supported", images: "unknown" },
    reasoning: {
      control: {
        dialect: "openai-effort",
        status: "supported",
        evidence: providerDoc("tokenrouter-reasoning-effort-validated"),
      },
      acceptedEfforts: ["low", "medium", "high"],
      outputShapes: ["reasoning-content"],
    },
    cache: {
      kind: "affinity-key",
      affinityField: "prompt_cache_key",
      cacheAffectingFields: [
        "messages",
        "tools",
        "tool_choice",
        "prompt_cache_key",
      ],
    },
    usage: {
      cachedInput: ["usage.prompt_tokens_details.cached_tokens"],
      reasoningOutput: ["usage.completion_tokens_details.reasoning_tokens"],
    },
    terminal: {
      proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS,
      naturalEofAccepted: false,
    },
  },
  tokenharbor: {
    evidence: providerDoc("tokenharbor-chat-completions"),
    capabilities: { tools: "supported", images: "unknown" },
    reasoning: {
      control: {
        dialect: "openai-effort",
        status: "supported",
        evidence: providerDoc("tokenharbor-chat-completions"),
      },
      outputShapes: ["reasoning-content", "reasoning-field", "structured-details"],
    },
    cache: {
      kind: "explicit-breakpoint",
      cacheAffectingFields: ["messages", "tools", "tool_choice", "cache_control"],
    },
    usage: {
      cachedInput: [
        "usage.cache_read_input_tokens",
        "usage.prompt_tokens_details.cached_tokens",
      ],
      cacheWrite: ["usage.cache_creation_input_tokens"],
      reasoningOutput: ["usage.completion_tokens_details.reasoning_tokens"],
    },
    terminal: {
      proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS,
      naturalEofAccepted: false,
    },
  },
  refuseless: catalogGatewayLayer({
    doc: "https://docs.refuseless.com/api/chat-completions",
    keyEnv: "REFUSELESS_API_KEY",
    baseUrlEnv: "REFUSELESS_BASE_URL",
    streamOptions: "supported",
    cache: { kind: "automatic-prefix" },
    reasoning: noneDisablesReasoning("https://docs.refuseless.com/guides/reasoning"),
  }),
  subq: {
    evidence: providerDoc(SUBQ_RESPONSES_DOC),
    transport: { authType: "bearer", keyEnv: "SUBQ_API_KEY", baseUrlEnv: "SUBQ_BASE_URL", chatPath: "/responses", modelsPath: "/models", systemPolicy: "provider-system-field" },
    capabilities: { structuredOutput: "supported", streamOptions: "unsupported" },
    reasoning: {
      control: { dialect: "openai-nested-reasoning", status: "supported", evidence: providerDoc(SUBQ_RESPONSES_DOC) },
      disable: "unsupported",
      disableForm: "none-documented",
      outputShapes: ["reasoning-content"],
    },
    sampling: { omit: ["temperature", "top_p"] },
    cache: { kind: "none-documented" },
    usage: {
      cachedInput: ["usage.input_tokens_details.cached_tokens"],
      reasoningOutput: ["usage.output_tokens_details.reasoning_tokens"],
    },
    terminal: { proofs: ["response-completed", "response-incomplete"], naturalEofAccepted: false },
  },
  silkcompute: catalogGatewayLayer({
    doc: "https://silkcompute.com/docs/anthropic-and-responses",
    keyEnv: "SILK_API_KEY",
    baseUrlEnv: "SILK_BASE_URL",
    streamOptions: "supported",
    cache: { kind: "automatic-prefix" },
    reasoning: noneDisablesReasoning("https://silkcompute.com/docs/reasoning"),
  }),
  unrestricted: catalogGatewayLayer({
    doc: "https://unrestricted.sh/reference",
    keyEnv: "UNRESTRICTED_API_KEY",
    baseUrlEnv: "UNRESTRICTED_BASE_URL",
    streamOptions: "unknown",
    cache: { kind: "automatic-prefix" },
  }),
  unaligned: catalogGatewayLayer({
    doc: "https://unaligned.pw/docs/openai",
    keyEnv: "UNALIGNED_API_KEY",
    baseUrlEnv: "UNALIGNED_BASE_URL",
    streamOptions: "supported",
    cache: { kind: "automatic-prefix", affinityField: "prompt_cache_key" },
  }),
  respan: catalogGatewayLayer({
    doc: "https://www.respan.ai/docs/ai-gateway/requests/chat-completions",
    keyEnv: "RESPAN_API_KEY",
    baseUrlEnv: "RESPAN_GATEWAY_BASE_URL",
    streamOptions: "supported",
    cache: { kind: "automatic-prefix", affinityField: "prompt_cache_key" },
    usage: {
      cachedInput: [
        "usage.prompt_tokens_details.cached_tokens",
        "usage.cache_read_input_tokens",
        "usage.prompt_cache_hit_tokens",
      ],
      cacheWrite: [
        "usage.prompt_tokens_details.cache_write_tokens",
        "usage.cache_creation_input_tokens",
      ],
    },
  }),
  fireworks: {
    evidence: providerDoc("fireworks-chat-completions"),
    capabilities: { tools: "supported" },
    reasoning: {
      control: {
        dialect: "openai-effort",
        status: "supported",
        evidence: providerDoc("fireworks-reasoning-effort"),
      },
      outputShapes: ["reasoning-content"],
    },
    cache: {
      kind: "affinity-key",
      affinityField: "prompt_cache_key",
      isolationField: "prompt_cache_isolation_key",
      cacheAffectingFields: [
        "messages",
        "tools",
        "allowed_tools",
        "reasoning_effort",
        "reasoning_history",
        "prompt_cache_key",
        "prompt_cache_isolation_key",
      ],
    },
    terminal: {
      proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS,
      naturalEofAccepted: false,
    },
  },
  hetzner: {
    evidence: codeFact("hetzner-experiments"),
    capabilities: { tools: "supported" },
    reasoning: {
      control: {
        dialect: "glm-enable-thinking",
        status: "unknown",
        evidence: codeFact("hetzner-stepfun-style"),
      },
      replayScope: "tool-turn",
      outputShapes: ["reasoning-content"],
    },
    terminal: {
      proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS,
      naturalEofAccepted: false,
    },
  },
  "merge-gateway": {
    evidence: providerDoc("merge-gateway-reasoning"),
    capabilities: { tools: "supported", images: "unknown" },
    reasoning: {
      control: {
        dialect: "openai-effort",
        status: "supported",
        evidence: providerDoc("merge-gateway-openai-route"),
      },
      acceptedEfforts: ["low", "medium", "high"],
      outputShapes: ["reasoning-content", "reasoning-field"],
      replayScope: "tool-turn",
    },
    usage: {
      cachedInput: ["usage.prompt_tokens_details.cached_tokens"],
    },
    terminal: {
      proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS,
      naturalEofAccepted: false,
    },
  },
  explabs: {
    evidence: providerDoc("experiential-gateway"),
    capabilities: { tools: "supported", images: "unknown" },
    reasoning: {
      control: {
        dialect: "openai-effort",
        status: "supported",
        evidence: providerDoc("experiential-unified-effort"),
      },
      acceptedEfforts: ["low", "medium", "high", "xhigh", "max"],
      disable: "supported",
      disableForm: "effort-none",
      outputShapes: ["reasoning-content", "reasoning-field"],
      replayScope: "tool-turn",
    },
    usage: {
      cachedInput: ["usage.prompt_tokens_details.cached_tokens"],
    },
    terminal: {
      proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS,
      naturalEofAccepted: false,
    },
  },
  vercel: {
    evidence: providerDoc("vercel-ai-gateway-responses"),
    transport: { authType: "bearer", systemPolicy: "developer-fallback" },
    capabilities: {
      tools: "supported",
      images: "unknown",
      structuredOutput: "supported",
    },
    reasoning: {
      control: {
        dialect: "openai-nested-reasoning",
        status: "supported",
        evidence: providerDoc("vercel-ai-gateway-reasoning-options"),
      },
      acceptedEfforts: [],
      disable: "supported",
      disableForm: "omit-control",
      outputShapes: ["encrypted-reasoning-items"],
      replayScope: "tool-turn",
      finalTurnPreservation: "unsupported",
    },
    cache: {
      kind: "automatic-prefix",
      affinityField: "prompt_cache_key",
      cacheAffectingFields: [
        "input",
        "tools",
        "tool_choice",
        "reasoning",
        "prompt_cache_key",
        "caching",
        "cache_ttl",
      ],
    },
    usage: {
      cachedInput: ["usage.input_tokens_details.cached_tokens"],
      cacheWrite: ["usage.input_tokens_details.cache_creation_tokens"],
    },
    terminal: {
      proofs: ["response-completed", "response-incomplete"],
      naturalEofAccepted: false,
    },
  },
  orcarouter: {
    evidence: providerDoc("orcarouter-reasoning"),
    capabilities: { tools: "supported", images: "unknown" },
    reasoning: {
      control: {
        dialect: "openai-effort",
        status: "supported",
        evidence: providerDoc("orcarouter-unified-effort"),
      },
      acceptedEfforts: ["low", "medium", "high"],
      outputShapes: ["reasoning-content"],
      replayScope: "tool-turn",
    },
    usage: {
      cachedInput: ["usage.prompt_tokens_details.cached_tokens"],
    },
    terminal: {
      proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS,
      naturalEofAccepted: false,
    },
  },
  free: {
    evidence: codeFact("zen-kilo-free-gateways"),
    transport: { authType: "none-keyless", systemPolicy: "single-leading" },
    capabilities: { tools: "supported" },
    reasoning: {
      control: {
        dialect: "none",
        status: "unknown",
        evidence: codeFact("free-gateway-contracts-unknown"),
      },
      outputShapes: ["reasoning-content"],
    },
    cache: {
      kind: "automatic-prefix",
      cacheAffectingFields: [
        "messages",
        "tools",
        "tool_choice",
        "thinking",
        "reasoning_effort",
      ],
    },
    usage: {
      cachedInput: [
        "usage.prompt_tokens_details.cached_tokens",
        "usage.prompt_cache_hit_tokens",
        "usage.input_tokens_details.cached_tokens",
      ],
      reasoningOutput: [
        "usage.completion_tokens_details.reasoning_tokens",
        "usage.output_tokens_details.reasoning_tokens",
      ],
    },
    terminal: {
      proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS,
      naturalEofAccepted: false,
    },
  },
  "aws-mantle": {
    evidence: codeFact("aws-mantle-compatible"),
    capabilities: { tools: "supported" },
    reasoning: {
      control: {
        dialect: "chat-template-thinking",
        status: "unknown",
        evidence: codeFact("aws-mantle-model-scoped"),
      },
      outputShapes: ["reasoning-content"],
    },
    terminal: {
      proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS,
      naturalEofAccepted: false,
    },
  },
  deepseek: {
    evidence: providerDoc("deepseek-official-api"),
    transport: { authType: "bearer", systemPolicy: "single-leading" },
    capabilities: { tools: "supported", images: "supported" },
    reasoning: {
      control: {
        dialect: "deepseek-thinking",
        status: "supported",
        evidence: providerDoc("deepseek-thinking-mode"),
      },
      acceptedEfforts: ["low", "high", "max"],
      disable: "supported",
      disableForm: "thinking-disabled",
      outputShapes: ["reasoning-content"],
      replayScope: "tool-turn",
      finalTurnPreservation: "supported",
    },
    cache: {
      kind: "automatic-prefix",
      cacheAffectingFields: ["messages", "tools", "thinking", "reasoning_effort"],
    },
    usage: {
      cachedInput: ["usage.prompt_cache_hit_tokens"],
      reasoningOutput: ["usage.completion_tokens_details.reasoning_tokens"],
    },
    terminal: {
      proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS,
      naturalEofAccepted: false,
    },
  },
  kimi: {
    evidence: providerDoc("kimi-moonshot-api"),
    transport: { authType: "bearer", systemPolicy: "single-leading" },
    capabilities: { tools: "supported", images: "supported" },
    reasoning: {
      control: {
        dialect: "kimi-template-thinking",
        status: "supported",
        evidence: providerDoc("kimi-thinking"),
      },
      disable: "supported",
      disableForm: "template-thinking-false",
      outputShapes: ["reasoning-content"],
      replayScope: "configurable",
      finalTurnPreservation: "supported",
    },
    cache: {
      kind: "automatic-prefix",
      cacheAffectingFields: ["messages", "tools", "thinking"],
    },
    usage: {
      cachedInput: [
        "usage.prompt_tokens_details.cached_tokens",
        "usage.cached_tokens",
      ],
      reasoningOutput: ["usage.completion_tokens_details.reasoning_tokens"],
    },
    terminal: {
      proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS,
      naturalEofAccepted: false,
    },
  },
  mimo: {
    evidence: providerDoc("xiaomi-mimo-api"),
    transport: { authType: "bearer", systemPolicy: "single-leading" },
    capabilities: {
      tools: "supported",
      images: "supported",
      structuredOutput: "supported",
    },
    reasoning: {
      control: {
        dialect: "deepseek-thinking",
        status: "supported",
        evidence: providerDoc("mimo-deep-thinking"),
      },
      acceptedEfforts: [],
      disable: "supported",
      disableForm: "thinking-disabled",
      outputShapes: ["reasoning-content"],
      replayScope: "all-history",
      finalTurnPreservation: "required",
    },
    cache: {
      kind: "automatic-prefix",
      cacheAffectingFields: ["messages", "tools", "thinking"],
    },
    usage: {
      cachedInput: ["usage.prompt_tokens_details.cached_tokens"],
      reasoningOutput: ["usage.completion_tokens_details.reasoning_tokens"],
    },
    terminal: {
      proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS,
      naturalEofAccepted: false,
    },
  },
  glm: {
    evidence: providerDoc("zhipu-glm-api"),
    transport: { authType: "bearer", systemPolicy: "single-leading" },
    capabilities: { tools: "supported", images: "supported" },
    reasoning: {
      control: {
        dialect: "glm-enable-thinking",
        status: "supported",
        evidence: providerDoc("glm-thinking"),
      },
      disable: "supported",
      disableForm: "template-enable-thinking-false",
      outputShapes: ["reasoning-content"],
      replayScope: "tool-turn",
      finalTurnPreservation: "supported",
    },
    cache: {
      kind: "automatic-prefix",
      cacheAffectingFields: ["messages", "tools", "thinking"],
    },
    usage: {
      cachedInput: ["usage.prompt_tokens_details.cached_tokens"],
      reasoningOutput: ["usage.completion_tokens_details.reasoning_tokens"],
    },
    terminal: {
      proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS,
      naturalEofAccepted: false,
    },
  },
  minimax: {
    evidence: providerDoc("minimax-api"),
    transport: { authType: "bearer", systemPolicy: "single-leading" },
    capabilities: { tools: "supported", images: "supported" },
    reasoning: {
      control: {
        dialect: "none",
        status: "unsupported",
        evidence: providerDoc("minimax-reasoning"),
      },
      outputShapes: ["reasoning-content"],
      replayScope: "configurable",
      finalTurnPreservation: "supported",
    },
    cache: {
      kind: "automatic-prefix",
      cacheAffectingFields: ["messages", "tools"],
    },
    usage: {
      cachedInput: ["usage.prompt_tokens_details.cached_tokens"],
      reasoningOutput: ["usage.completion_tokens_details.reasoning_tokens"],
    },
    terminal: {
      proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS,
      naturalEofAccepted: false,
    },
  },
  grok: {
    ...grokResponsesLayer,
    transport: { authType: "bearer", keyEnv: "XAI_API_KEY", baseUrlEnv: "XAI_BASE_URL" },
  },
  supergrok: {
    ...grokResponsesLayer,
    transport: { authType: "bearer", keyEnv: "SUPERGROK_ACCESS_TOKEN" },
  },
  codex: {
    evidence: providerDoc("codex-responses"),
    transport: { authType: "bearer", systemPolicy: "single-leading" },
    capabilities: { tools: "supported", images: "supported" },
    reasoning: {
      control: {
        dialect: "openai-nested-reasoning",
        status: "supported",
        evidence: providerDoc("codex-responses-reasoning"),
      },
      generation: "optional",
      outputShapes: ["encrypted-reasoning-items"],
      replayScope: "all-history",
      finalTurnPreservation: "supported",
    },
    cache: {
      kind: "automatic-prefix",
      affinityField: "prompt_cache_key",
      cacheAffectingFields: ["instructions", "input", "tools", "parallel_tool_calls", "reasoning.effort", "text.verbosity", "prompt_cache_key"],
    },
    usage: {
      cachedInput: [
        "usage.prompt_tokens_details.cached_tokens",
        "usage.input_tokens_details.cached_tokens",
      ],
      reasoningOutput: [
        "usage.completion_tokens_details.reasoning_tokens",
        "usage.output_tokens_details.reasoning_tokens",
      ],
    },
    terminal: { proofs: ["response-completed", "response-incomplete"], naturalEofAccepted: false },
  },
  copilot: {
    evidence: providerDoc("copilot-api"),
    transport: { authType: "bearer", systemPolicy: "single-leading" },
    capabilities: { tools: "supported", images: "supported" },
    reasoning: {
      control: {
        dialect: "openai-effort",
        status: "supported",
        evidence: providerDoc("copilot-reasoning"),
      },
      generation: "optional",
      acceptedEfforts: ["none", "minimal", "low", "medium", "high", "xhigh"],
      outputShapes: ["reasoning-content", "thought-signature", "encrypted-reasoning-items"],
      replayScope: "tool-turn",
    },
    cache: {
      kind: "automatic-prefix",
      cacheAffectingFields: ["messages", "tools", "system", "cache_control"],
    },
    usage: {
      cachedInput: [
        "usage.prompt_tokens_details.cached_tokens",
        "usage.cache_read_input_tokens",
      ],
      cacheWrite: ["usage.cache_creation_input_tokens"],
      reasoningOutput: ["usage.completion_tokens_details.reasoning_tokens"],
    },
    terminal: { proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS, naturalEofAccepted: false },
  },
  kiro: {
    evidence: providerDoc("kiro-eventstream"),
    transport: { authType: "bearer", systemPolicy: "single-leading" },
    capabilities: { tools: "supported", images: "supported" },
    reasoning: {
      control: {
        dialect: "anthropic-thinking",
        status: "supported",
        evidence: providerDoc("kiro-reasoning"),
      },
      generation: "optional",
      acceptedEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
      outputShapes: ["reasoning-content"],
      replayScope: "all-history",
    },
    cache: {
      kind: "automatic-prefix",
      cacheAffectingFields: ["messages", "tools"],
    },
    usage: {
      cachedInput: [
        "usage.cachedTokens",
        "usage.cachedPromptTokens",
      ],
      cacheWrite: ["usage.cacheCreationTokens"],
    },
    terminal: { proofs: ["message-stop"], naturalEofAccepted: false },
  },
};

const freeGatewayEffortLayer: ProviderProfileLayer = {
  evidence: codeFact("zen-kilo-free-effort-probed"),
  transport: { authType: "none-keyless", systemPolicy: "single-leading" },
  capabilities: { tools: "supported" },
  reasoning: {
    control: {
      dialect: "openai-effort",
      status: "supported",
      evidence: codeFact("zen-kilo-free-effort-probed"),
    },
    generation: "optional",
    acceptedEfforts: ["none", "low", "medium", "high"],
    disable: "supported",
    disableForm: "effort-none",
    outputShapes: ["reasoning-content", "reasoning-field", "structured-details"],
  },
  outputBudget: {
    sharedReasoningCap: true,
    visibleAnswerReserveTokens: 1024,
    mandatoryReasoningReserveTokens: 0,
  },
  terminal: {
    proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS,
    naturalEofAccepted: false,
  },
};

export const FAMILYLESS_ENDPOINT_LAYERS: Partial<
  Record<ProviderId, ProviderProfileLayer>
> = {
  free: freeGatewayEffortLayer,
  tokenrouter: FAMILY_LAYERS.tokenrouter!,
  constellation: FAMILY_LAYERS.constellation!,
  hinoki: FAMILY_LAYERS.hinoki!,
};

export const GATEWAY_FAMILY_EXCLUDED_PROVIDERS: Readonly<
  Record<string, readonly ProviderId[]>
> = {
  "mimo-v2": ["free", "bynara"],
};

export const kimiMandatoryLayer: ProviderProfileLayer = {  evidence: viaGateway("kimi-k3-k2p7-official-contract"),
  reasoning: {
    generation: "mandatory",
    replayScope: "all-history",
    finalTurnPreservation: "required",
  },
  outputBudget: {
    sharedReasoningCap: true,
    visibleAnswerReserveTokens: 2048,
    mandatoryReasoningReserveTokens: 4096,
  },
};

export const kimiConfigurableLayer: ProviderProfileLayer = {
  evidence: viaGateway("kimi-k2p6-official-contract"),
  reasoning: {
    generation: "optional",
    replayScope: "configurable",
    finalTurnPreservation: "supported",
  },
};

export const kimiNoPreservationLayer: ProviderProfileLayer = {
  evidence: viaGateway("kimi-k2p5-official-contract"),
  reasoning: {
    generation: "optional",
    replayScope: "tool-turn",
    finalTurnPreservation: "unsupported",
  },
};

export const deepseekV4DefaultOn: ProviderProfileLayer = {
  evidence: viaGateway("deepseek-v4-default-thinking"),
  reasoning: {
    generation: "default-on",
    replayScope: "tool-turn",
    outputShapes: ["reasoning-content"],
  },
};

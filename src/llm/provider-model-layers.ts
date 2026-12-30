import { isGateway } from "./gateways/registry.js";
import { gatewayProfile } from "./gateways/profile.js";
import type { ProviderId } from "../types.js";
import { classifyBynaraModel } from "./model-families.js";
import type { ProviderProfileLayer } from "./provider-profile.js";
import {
  codeFact,
  kimiConfigurableLayer,
  kimiMandatoryLayer,
  kimiNoPreservationLayer,
  providerDoc,
} from "./provider-profile-layers.js";
import { MODEL_RULES } from "./model-layers/model-rules.js";
import { nvidiaModelLayer } from "./model-layers/nvidia-layer.js";
import { modelCatalogFacts } from "./capabilities.js";
import { constellationModelLayer } from "./constellation-profile.js";
import { geminiModelLayer } from "./gemini-thinking.js";
import { antigravityModelMetadata } from "./antigravity/antigravity-models.js";
import { hinokiModelLayer } from "./hinoki-profile.js";
import { openAiEffortCatalogLayer } from "./catalog-effort-layer.js";
import { catalogDrivesEffortLayer } from "./capability/catalog-trust.js";
import { catalogEffortList } from "./catalog-facts.js";
import { documentedMistralReasoning } from "./mistral-models.js";
import { documentedMetaLimits, metaModelReasoning } from "./meta-models.js";
import { isRiverDeepSeekModel } from "./river-models.js";
import { sarvamModelLayer } from "./sarvam-profile.js";
import { opencodeGoModelLayer } from "./opencode-go-profile.js";
import {
  AWS_MANTLE_ANTHROPIC_MODEL,
  LING_NO_REASONING,
  LING_PATTERN,
  OPENROUTER_REASONING_PATTERN,
  QWEN3_MAX_GATEWAY_EFFORTS,
  QWEN3_MAX_PATTERN,
} from "./model-layers/model-patterns.js";
export { QWEN3_MAX_GATEWAY_EFFORTS, QWEN3_MAX_PATTERN };

function bynaraModelLayer(model: string): ProviderProfileLayer | undefined {
  if (LING_PATTERN.test(model)) return LING_NO_REASONING;
  if (QWEN3_MAX_PATTERN.test(model)) return QWEN3_MAX_GATEWAY_EFFORTS;
  switch (classifyBynaraModel(model)) {
    case "kimi":
      return {
        evidence: codeFact("bynara-kimi"),
        reasoning: {
          generation: "default-on",
          control: {
            dialect: "kimi-template-thinking",
            status: "supported",
            evidence: codeFact("bynara-kimi"),
          },
          acceptedEfforts: ["low", "high"],
          disable: "supported",
          disableForm: "template-thinking-false",
          replayScope: "tool-turn",
        },
      };
    case "deepseek":
    case "agnes":
      return {
        evidence: codeFact("bynara-effort"),
        reasoning: {
          generation: "default-on",
          control: {
            dialect: "openai-effort",
            status: "supported",
            evidence: codeFact("bynara-effort"),
          },
          acceptedEfforts: ["none", "low", "medium", "high"],
          disable: "supported",
          disableForm: "effort-none",
        },
      };
    case "stepfun":
      return {
        evidence: codeFact("bynara-stepfun"),
        reasoning: {
          control: {
            dialect: "openai-effort",
            status: "supported",
            evidence: codeFact("bynara-stepfun"),
          },
          acceptedEfforts: ["low", "medium", "high"],
          disable: "unsupported",
          disableForm: "none-documented",
        },
      };
    case "qwen":
      return {
        evidence: codeFact("bynara-qwen38-live-probed"),
        reasoning: {
          generation: "default-on",
          control: {
            dialect: "openai-effort",
            status: "supported",
            evidence: codeFact("bynara-qwen38-live-probed"),
          },
          acceptedEfforts: ["low", "medium", "xhigh"],
          disable: "supported",
          disableForm: "effort-none",
        },
      };
    default:
      return undefined;
  }
}

function agentrouterModelLayer(
  model: string,
): ProviderProfileLayer | undefined {
  const m = model.toLowerCase();
  if (/(?:^|\/)gpt-6/.test(m)) {
    return {
      evidence: codeFact("agentrouter-gpt-effort"),
      reasoning: {
        generation: "default-on",
        control: {
          dialect: "openai-effort",
          status: "supported",
          evidence: codeFact("agentrouter-gpt-effort"),
        },
        acceptedEfforts: ["minimal", "low", "medium", "high", "xhigh"],
        disable: "unsupported",
        disableForm: "effort-minimal-floor",
      },
    };
  }
  if (/(?:^|\/)gpt-5|(?:^|\/)o[134](?:\b|-)/.test(m)) {
    return {
      evidence: codeFact("agentrouter-gpt-effort"),
      reasoning: {
        generation: "default-on",
        control: {
          dialect: "openai-effort",
          status: "supported",
          evidence: codeFact("agentrouter-gpt-effort"),
        },
        acceptedEfforts: ["minimal", "low", "medium", "high"],
        disable: "unsupported",
        disableForm: "effort-minimal-floor",
      },
    };
  }
  if (/deepseek/.test(m)) {
    return {
      evidence: codeFact("agentrouter-deepseek-thinking"),
      reasoning: {
        generation: "default-on",
        control: {
          dialect: "deepseek-thinking",
          status: "supported",
          evidence: codeFact("agentrouter-deepseek-thinking"),
        },
        acceptedEfforts: ["low", "high", "max"],
        defaultEffort: "high",
        disable: "supported",
        disableForm: "thinking-disabled",
        replayScope: "tool-turn",
        finalTurnPreservation: "supported",
        outputShapes: ["reasoning-content"],
      },
    };
  }
  if (/glm/.test(m)) {
    return {
      evidence: codeFact("agentrouter-glm-disabled"),
      reasoning: {
        generation: "default-on",
        control: {
          dialect: "deepseek-thinking",
          status: "supported",
          evidence: codeFact("agentrouter-glm-disabled"),
        },
        disable: "supported",
        disableForm: "thinking-disabled",
      },
    };
  }
  if (/claude/.test(m)) {
    return {
      evidence: codeFact("agentrouter-claude-effort"),
      reasoning: {
        generation: "optional",
        control: {
          dialect: "openai-effort",
          status: "supported",
          evidence: codeFact("agentrouter-claude-effort"),
        },
        acceptedEfforts: ["low", "medium", "high"],
        disable: "supported",
        disableForm: "omit-control",
      },
    };
  }
  return undefined;
}

function openrouterModelLayer(model: string): ProviderProfileLayer | undefined {
  if (/kimi-k3|kimi-k2\.7/.test(model)) return kimiMandatoryLayer;
  if (/kimi-k2\.6/.test(model)) return kimiConfigurableLayer;
  if (/kimi-k2\.5|kimi-k2(?:\b|-)/.test(model)) return kimiNoPreservationLayer;
  if (!OPENROUTER_REASONING_PATTERN.test(model)) return undefined;
  return {
    evidence: providerDoc("openrouter-reasoning"),
    reasoning: {
      generation: "default-on",
      control: {
        dialect: "openai-nested-reasoning",
        status: "supported",
        evidence: providerDoc("openrouter-reasoning"),
      },
      acceptedEfforts: ["low", "medium", "high"],
      replayScope: "tool-turn",
      finalTurnPreservation: "supported",
      outputShapes: ["reasoning-content", "structured-details"],
    },
  };
}

function metaModelLayer(model: string): ProviderProfileLayer {
  const published = modelCatalogFacts("meta", model)?.reasoning;
  const reasoning = metaModelReasoning(model, published);
  const limits = documentedMetaLimits(model);
  const efforts = Array.isArray(reasoning?.supportedEfforts) ? reasoning.supportedEfforts : [];
  const evidence = published
    ? { source: "catalog" as const, confidence: "high" as const }
    : providerDoc("https://dev.meta.ai/docs/reasoning");
  const supported = reasoning?.supported;
  return {
    evidence,
    ...(limits ? { limits: { ...limits, source: "provider-doc" as const } } : {}),
    reasoning: {
      generation: supported === false ? "none" : reasoning?.mandatory === true ? "mandatory"
        : supported === true ? "optional" : "unknown",
      generationEvidence: evidence,
      control: {
        dialect: "meta-reasoning-effort",
        status: supported === false || (Array.isArray(reasoning?.supportedEfforts) && efforts.length === 0)
          ? "unsupported" : efforts.length > 0 ? "supported" : "unknown",
        evidence,
      },
      acceptedEfforts: efforts,
      disable: reasoning?.mandatory === false ? "supported" : "unsupported",
      disableForm: efforts.includes("none") ? "effort-none" : "none-documented",
      ...(reasoning?.defaultEffort ? { defaultEffort: reasoning.defaultEffort } : {}),
    },
  };
}

function antigravityModelLayer(model: string): ProviderProfileLayer {
  const metadata = antigravityModelMetadata(model);
  return {
    evidence: codeFact("antigravity-v1internal"),
    capabilities: {
      images: metadata.supportsImages ? "supported" : "unsupported",
    },
    reasoning: {
      generation: metadata.supportsThinking ? "mandatory" : "none",
      acceptedEfforts: metadata.supportsThinking ? metadata.supportedEfforts : [],
    },
    limits: {
      contextTokens: metadata.maxTokens,
      outputTokens: metadata.maxOutputTokens,
      source: metadata.live ? "catalog" : "provider-doc",
    },
  };
}

export function modelLayerFor(
  provider: ProviderId,
  model: string,
): ProviderProfileLayer | undefined {
  if (isGateway(provider)) return gatewayProfile(provider, model, modelCatalogFacts(provider, model));
  if (provider === "antigravity") return antigravityModelLayer(model);
  if (provider === "meta") return metaModelLayer(model);
  if (provider === "constellation") return constellationModelLayer(modelCatalogFacts(provider, model));
  if (provider === "hinoki") return hinokiModelLayer(modelCatalogFacts(provider, model));
  if (provider === "sarvam") return sarvamModelLayer(modelCatalogFacts(provider, model));
  if (provider === "opencode-go") return opencodeGoModelLayer(model, modelCatalogFacts(provider, model));
  if (catalogDrivesEffortLayer(provider)) return openAiEffortCatalogLayer(modelCatalogFacts(provider, model));
  if (provider === "cline") {
    const fallback = MODEL_RULES.cline?.find((rule) => rule.pattern.test(model))?.layer;
    const reasoning = modelCatalogFacts(provider, model)?.reasoning;
    if (reasoning?.supported === undefined) return fallback;
    const evidence = { source: "catalog" as const, confidence: "high" as const };
    return {
      ...fallback,
      evidence,
      reasoning: {
        ...fallback?.reasoning,
        generation: reasoning.supported === false ? "none"
          : reasoning.mandatory === true ? "mandatory"
          : reasoning.defaultEnabled === true ? "default-on" : "optional",
        generationEvidence: evidence,
        ...(reasoning.mandatory === undefined ? {} : {
          disable: reasoning.mandatory ? "unsupported" : "supported",
        }),
      },
    };
  }
  if (provider === "mistral" || provider === "river") {
    const reasoning = modelCatalogFacts(provider, model)?.reasoning ??
      (provider === "mistral" ? documentedMistralReasoning(model) : undefined);
    const efforts = catalogEffortList(reasoning?.supportedEfforts) ?? [];
    const supported = reasoning?.supported === true;
    const mandatory = reasoning?.mandatory === true;
    const evidence = providerDoc(provider === "river"
      ? "https://docs.river.ai/guides/inference-controls/"
      : "https://docs.mistral.ai/studio/conversations/reasoning");
    return {
      evidence,
      reasoning: {
        generation: mandatory ? "mandatory" : supported ? "optional" : "none",
        control: {
          dialect: "openai-effort",
          status: supported && efforts.length > 0 ? "supported" : "unsupported",
          evidence,
        },
        acceptedEfforts: efforts,
        disable: efforts.includes("none") ? "supported" : "unsupported",
        disableForm: efforts.includes("none") ? "effort-none" : "none-documented",
        ...(reasoning?.defaultEffort ? { defaultEffort: reasoning.defaultEffort } : {}),
        ...(provider === "river" && isRiverDeepSeekModel(model)
          ? { finalTurnPreservation: "required" as const }
          : {}),
      },
    };
  }
  if (provider === "gemini") {
    return geminiModelLayer(model, modelCatalogFacts(provider, model)?.reasoning?.supported);
  }
  if (provider === "nvidia") return nvidiaModelLayer(model);
  if (provider === "bynara") return bynaraModelLayer(model);
  if (provider === "agentrouter") return agentrouterModelLayer(model);
  if (provider === "openrouter") return openrouterModelLayer(model);
  if (provider === "aws-mantle") {
    return AWS_MANTLE_ANTHROPIC_MODEL.test(model)
      ? MODEL_RULES.anthropic?.find((rule) => rule.pattern.test(model))?.layer
      : nvidiaModelLayer(model);
  }
  return MODEL_RULES[provider]?.find((rule) => rule.pattern.test(model))?.layer;
}

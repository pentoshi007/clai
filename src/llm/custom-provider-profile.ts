import { createHash } from "node:crypto";

import {
  resolveProviderProfile,
  type FinalTurnPreservation,
  type ProfileReplayScope,
  type ProfileTriState,
  type ProviderProfile,
  type ProviderProfileLayer,
  type ReasoningDisableForm,
  type ReasoningControlDialect,
  type ReasoningGeneration,
  type ReasoningOutputShape,
} from "./provider-profile.js";
import { customDefinitionFor } from "./custom-profile-resolver.js";
import type { CustomProviderApi } from "./custom-providers.js";
import { modelCatalogFacts } from "./capabilities.js";
import { compatibleProtocols } from "./gateways/profile.js";
import {
  catalogLayerFor,
  directDeepSeekV4Layer,
  modelFamilyLayerFor,
  observedRouteProfile,
} from "./provider-profiles.js";
import type { ReasoningStyle } from "./http.js";
import type { CachePolicyKind, LimitSource } from "./provider-profile.js";
import { customProfileLayer } from "./profile/custom-layer.js";
export { customProfileLayer };
export { validateCustomProviderProfile } from "./profile/spec-validation.js";

export type CustomAuthType = "bearer" | "custom-headers" | "none-keyless";

export interface CustomProviderProfileSpec {
  readonly authType?: CustomAuthType | undefined;
  readonly keyEnv?: string | undefined;
  readonly baseUrlEnv?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly tools?: ProfileTriState | undefined;
  readonly images?: ProfileTriState | undefined;
  readonly structuredOutput?: ProfileTriState | undefined;
  readonly streamOptions?: ProfileTriState | undefined;
  readonly reasoning?:
    | {
        readonly generation?: ReasoningGeneration | undefined;
        readonly controlDialect?: ReasoningControlDialect | undefined;
        readonly acceptedEfforts?: readonly string[] | undefined;
        readonly disable?: ProfileTriState | undefined;
        readonly disableForm?: ReasoningDisableForm | undefined;
        readonly outputShapes?: readonly ReasoningOutputShape[] | undefined;
        readonly replayScope?: ProfileReplayScope | undefined;
        readonly finalTurnPreservation?: FinalTurnPreservation | undefined;
      }
    | undefined;
  readonly limits?:
    | {
        readonly contextTokens?: number | undefined;
        readonly outputTokens?: number | undefined;
        readonly source?: LimitSource | undefined;
      }
    | undefined;
  readonly cache?:
    | {
        readonly kind?: CachePolicyKind | undefined;
        readonly affinityField?: string | undefined;
        readonly isolationField?: string | undefined;
        readonly cacheAffectingFields?: readonly string[] | undefined;
      }
    | undefined;
  readonly usage?:
    | {
        readonly cachedInput?: readonly string[] | undefined;
        readonly uncachedInput?: readonly string[] | undefined;
        readonly cacheWrite?: readonly string[] | undefined;
        readonly reasoningOutput?: readonly string[] | undefined;
      }
    | undefined;
  readonly terminal?:
    | {
        readonly naturalEofAccepted?: boolean | undefined;
      }
    | undefined;
}

export function endpointPrivacyHash(baseUrl: string): string {
  return `sha256:${createHash("sha256")
    .update(baseUrl.replace(/\/$/, ""))
    .digest("hex")}`;
}

function isDirectDeepSeekRoute(baseUrl: string, model: string): boolean {
  let host = "";
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  return (
    (host === "api.deepseek.com" || host.endsWith(".deepseek.com")) &&
    /deepseek-v\d/i.test(model)
  );
}

function protocolLayer(id: string, model: string, api: CustomProviderApi): ProviderProfileLayer {
  const protocol = compatibleProtocols[api];
  const facts = modelCatalogFacts(id, model);
  const efforts = facts?.reasoning?.supportedEfforts;
  const evidence = { source: "builtin", confidence: "high" } as const;
  const disabled = facts?.reasoning?.supported === false;
  const cacheKey = facts?.acceptedParameters?.includes("prompt_cache_key");
  return {
    evidence,
    capabilities: { tools: facts?.tools === false ? "unsupported" : "supported" },
    reasoning: {
      control: { dialect: protocol.control, status: disabled ? "unsupported" : "supported", evidence },
      outputShapes: protocol.outputShapes,
      replayScope: api === "anthropic-messages" ? "tool-turn" : "all-history",
      finalTurnPreservation: "supported",
      ...(Array.isArray(efforts) && efforts.includes("none") ? { disableForm: "effort-none" } : {}),
    },
    terminal: protocol.terminal,
    usage: protocol.usage,
    cache: api === "anthropic-messages"
      ? { kind: "explicit-breakpoint", cacheAffectingFields: ["system", "messages", "tools", "cache_control"] }
      : { kind: "automatic-prefix", ...(cacheKey ? { affinityField: "prompt_cache_key" } : {}) },
  };
}

export function resolveCustomProviderProfile(input: {
  id: string;
  model: string;
  baseUrl: string;
  api?: CustomProviderApi | undefined;
  profile?: CustomProviderProfileSpec | undefined;
}): ProviderProfile {
  const layers: {
    userConfig?: ProviderProfileLayer;
    builtin?: ProviderProfileLayer;
    catalog?: ProviderProfileLayer;
    modelFamily?: ProviderProfileLayer;
  } = {};
  const userLayer = customProfileLayer(input.profile);
  if (userLayer) layers.userConfig = userLayer;
  if (input.api) layers.builtin = protocolLayer(input.id, input.model, input.api);
  if ((!input.api || input.api === "chat-completions") && isDirectDeepSeekRoute(input.baseUrl, input.model)) {
    layers.builtin = directDeepSeekV4Layer();
  }
  const catalog = catalogLayerFor(input.id, input.model);
  if (catalog) layers.catalog = catalog;
  const modelFamily = !input.api ? modelFamilyLayerFor(input.id, input.model) : undefined;
  if (modelFamily) layers.modelFamily = modelFamily;
  return resolveProviderProfile({
    provider: input.id,
    model: input.model,
    wireApi: input.api ?? "chat-completions",
    endpointHash: endpointPrivacyHash(input.baseUrl),
    layers,
  });
}

export function customProviderProfileFor(input: {
  provider: string;
  model: string;
  baseUrl: string;
}): ProviderProfile | undefined {
  const def = customDefinitionFor(input.provider);
  return observedRouteProfile(resolveCustomProviderProfile({
    id: input.provider,
    model: input.model,
    baseUrl: input.baseUrl,
    api: def?.api,
    profile: def?.profile,
  }));
}

export function customReasoningStyle(
  profile: CustomProviderProfileSpec | undefined,
): ReasoningStyle {
  const dialect = profile?.reasoning?.controlDialect;
  return dialect === "openai-effort" ? "openai" : "none";
}

export function resolveCustomHeaders(
  headers: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const resolved: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const match = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value.trim());
    if (!match) {
      resolved[name] = value;
      continue;
    }
    const envValue = process.env[match[1]!]?.trim();
    if (!envValue) {
      throw new Error(
        `custom provider header ${name} references unset environment variable ${match[1]}`,
      );
    }
    resolved[name] = envValue;
  }
  return resolved;
}

import { gatewayIds } from "../gateways/registry.js";
import type { ProviderId } from "../../types.js";

const CATALOG_VISION_PROVIDERS: ReadonlySet<ProviderId> = new Set<ProviderId>([
  "grok",
  "supergrok",
  "mistral",
  "river",
  "sarvam",
  "constellation",
  "hinoki",
  "refuseless",
  "unrestricted",
  "unaligned",
  "subq",
  "antigravity",
  "opencode-go",
  ...gatewayIds,
]);

const CATALOG_MANDATORY_REASONING_PROVIDERS: ReadonlySet<ProviderId> =
  new Set<ProviderId>([...gatewayIds, "cline", "river", "sarvam", "hinoki", "refuseless", "silkcompute", "subq", "grok", "supergrok", "antigravity"]);

const CATALOG_REASONING_SUPPORT_PROVIDERS: ReadonlySet<string> = new Set<ProviderId>([
  "cline",
  "grok",
  "supergrok",
  "meta",
  "sarvam",
  "unaligned",
  "subq",
  "antigravity",
  "opencode-go",
  ...gatewayIds,
]);

const CATALOG_EFFORT_LAYER_PROVIDERS: ReadonlySet<ProviderId> = new Set<ProviderId>([
  "refuseless",
  "silkcompute",
]);

export function catalogDeclaresVision(provider: ProviderId): boolean {
  return CATALOG_VISION_PROVIDERS.has(provider);
}

export function catalogDeclaresMandatoryReasoning(
  provider: ProviderId,
): boolean {
  return CATALOG_MANDATORY_REASONING_PROVIDERS.has(provider);
}

export function catalogDeclaresReasoningSupport(provider: string): boolean {
  return CATALOG_REASONING_SUPPORT_PROVIDERS.has(provider);
}

export function catalogDrivesEffortLayer(provider: ProviderId): boolean {
  return CATALOG_EFFORT_LAYER_PROVIDERS.has(provider);
}

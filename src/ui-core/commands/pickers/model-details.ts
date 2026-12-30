import { antigravityModelMetadata } from "../../../llm/antigravity/antigravity-models.js";
import { displayReasoningEfforts } from "../../../llm/capabilities.js";
import { modelMaxOutputTokens, providerAdvertisedContextWindow } from "../../../llm/context-windows.js";
import { usesLiveCatalog } from "../../../llm/custom-profile-resolver.js";
import { isGrokProvider } from "../../../llm/grok-family.js";
import { formatTokenCount } from "../../../llm/token-usage.js";
import type { ProviderId } from "../../../types.js";

export function hasModelDetails(provider: ProviderId): boolean {
  return usesLiveCatalog(provider) || isGrokProvider(provider) || provider === "meta" || provider === "antigravity" || provider === "opencode-go" || provider === "subq";
}

export function modelPickerDetails(provider: ProviderId, model: string): string | undefined {
  if (!hasModelDetails(provider)) return undefined;
  const metadata = provider === "antigravity" ? antigravityModelMetadata(model) : undefined;
  const context = providerAdvertisedContextWindow(provider, model) ?? metadata?.maxTokens;
  const output = modelMaxOutputTokens(provider, model, metadata?.maxOutputTokens);
  const details = [context && `${formatTokenCount(context)} context`, output && `${formatTokenCount(output)} output`];
  if (provider !== "subq") {
    const efforts = displayReasoningEfforts(provider, model);
    details.push(efforts?.length ? `effort ${efforts.map((level) => level === "none" ? "off" : level).join(", ")}` : undefined);
  }
  return details.filter(Boolean).join(" · ") || undefined;
}

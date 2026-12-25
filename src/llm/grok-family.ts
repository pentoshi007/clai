export type GrokProviderId = "grok" | "supergrok";

export function isGrokProvider(provider: string | undefined): provider is GrokProviderId {
  return provider === "grok" || provider === "supergrok";
}

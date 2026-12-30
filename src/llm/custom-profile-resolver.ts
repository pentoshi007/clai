import { AsyncLocalStorage } from "node:async_hooks";
import { providerIds } from "../types.js";
import { isGateway } from "./gateways/registry.js";
import type { CustomProviderDef } from "./custom-providers.js";

const builtins: ReadonlySet<string> = new Set(providerIds);
const route = new AsyncLocalStorage<CustomProviderDef>();
let resolveDefinition: ((id: string) => CustomProviderDef | undefined) | undefined;

export function setCustomDefinitionResolver(resolver: (id: string) => CustomProviderDef | undefined): void {
  resolveDefinition = resolver;
}

export function withCustomDefinition<T>(definition: CustomProviderDef, run: () => T): T {
  return route.run(definition, run);
}

export function customDefinitionFor(provider: string): CustomProviderDef | undefined {
  if (builtins.has(provider)) return undefined;
  const active = route.getStore();
  return active?.id === provider ? active : resolveDefinition?.(provider);
}

export function customProfileSpecFor(provider: string) {
  return customDefinitionFor(provider)?.profile;
}

export function usesCustomAuth(provider: string): boolean {
  const auth = customProfileSpecFor(provider)?.authType;
  return auth === "custom-headers" || auth === "none-keyless";
}

export function usesLiveCatalog(provider: string): boolean {
  return isGateway(provider) || customDefinitionFor(provider)?.api !== undefined;
}

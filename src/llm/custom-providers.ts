import type { CompletionRequest, ProviderId } from "../types.js";
import { getCustomProviders } from "../store/config.js";
import { normalizeEndpointUrl, providerAliases, type LlmProvider, type ProviderAuth } from "./provider.js";
import type { CompatibleUsageAliases } from "./token-usage.js";
import { clearCustomCatalog, createCustomCatalog, customConnection } from "./custom-catalog.js";
import { createCustomWire } from "./custom-wire.js";
import { customReasoningStyle, validateCustomProviderProfile, type CustomProviderProfileSpec } from "./custom-provider-profile.js";
export type CustomProviderApi =
  | "chat-completions"
  | "responses"
  | "anthropic-messages";

export interface CustomProviderDef {
  readonly id: string;
  readonly displayName: string;
  readonly baseUrl: string;
  readonly envVar?: string | undefined;
  readonly keyEnv?: string | undefined;
  readonly baseUrlEnv?: string | undefined;
  readonly defaultModel: string;
  readonly api?: CustomProviderApi | undefined;
  readonly usageAliases?: CompatibleUsageAliases | undefined;
  readonly profile?: CustomProviderProfileSpec | undefined;
}

export function customProviderProfileErrors(
  def: CustomProviderDef,
): string[] {
  if (!def.profile) return [];
  return validateCustomProviderProfile(def.profile).errors;
}

export function buildCustomProvider(def: CustomProviderDef, detached = false): LlmProvider {
  const catalog = createCustomCatalog(def, detached);
  const wire = createCustomWire(def);
  const envVar = def.keyEnv ?? def.profile?.keyEnv ?? def.envVar;
  async function send(request: CompletionRequest, auth: ProviderAuth, onToken?: (token: string) => void) {
    const connection = customConnection(def, auth);
    return catalog.scoped(connection, () => wire(connection, request, onToken));
  }
  return {
    id: def.id as ProviderId,
    displayName: def.displayName,
    defaultModel: def.defaultModel,
    reasoningStyle: def.api === "chat-completions" && !def.profile?.reasoning?.controlDialect ? "openai" : customReasoningStyle(def.profile),
    ...(envVar ? { envVar } : {}),
    validateKey: (key) => key.trim().length >= 8,
    listModels: (auth) => catalog.listModels(auth),
    async ping(auth) {
      await catalog.listModels(auth, true);
    },
    withModelMetadata: catalog.withModelMetadata,
    complete: (request, auth) => send(request, auth),
    stream: send,
  };
}

export async function getCustomProviderIds(): Promise<string[]> {
  return getCustomProviders().map((def) => def.id);
}

export function findCustomProviderDef(
  id: string,
  defs: readonly CustomProviderDef[],
): CustomProviderDef | undefined {
  return defs.find((d) => d.id === id);
}

const providerCache = new Map<string, LlmProvider>();

export async function getCustomProvider(id: string): Promise<LlmProvider | undefined> {
  return getCustomProviderSync(id);
}

export function getCustomProviderSync(id: string): LlmProvider | undefined {
  const cached = providerCache.get(id);
  if (cached) return cached;
  const def = findCustomProviderDef(id, getCustomProviders());
  if (!def) return undefined;
  const built = buildCustomProvider(def);
  providerCache.set(id, built);
  return built;
}

export function invalidateCustomProviderCache(id?: string): void {
  clearCustomCatalog(id);
  if (id) providerCache.delete(id);
  else providerCache.clear();
}

export function materializeCustomProvider(def: CustomProviderDef): LlmProvider {
  return buildCustomProvider(def, true);
}

export function normalizeCustomProviderId(raw: string, existing: readonly string[]): string {
  const id = raw.trim().toLowerCase();
  if (!id) return "";
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) return "";
  if (existing.includes(id) || id in providerAliases) return "";
  return id;
}

export function normalizeCustomBaseUrl(raw: string): string {
  const input = raw.trim();
  if (!input || /[?#\s\\]/u.test(input) || /^(?!https?:)[a-z][a-z0-9+.-]*:\/\//i.test(input)) return "";
  try {
    const url = new URL(normalizeEndpointUrl(input.replace(/\/messages\/*$/i, "")));
    return url.username || url.password ? "" : url.href;
  } catch {
    return "";
  }
}

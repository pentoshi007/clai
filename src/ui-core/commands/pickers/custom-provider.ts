import { invalidateCustomProviderCache, materializeCustomProvider, normalizeCustomBaseUrl, normalizeCustomProviderId } from "../../../llm/custom-providers.js";
import type { CustomProviderApi, CustomProviderDef } from "../../../llm/custom-providers.js";
import { addCustomProvider, getConfig, getCustomProviders, getProviderModel, removeCustomProvider, setDefaultProvider, setProviderModel, updateConfig } from "../../../store/config.js";
import { setProviderSecret, unsetProviderSecret } from "../../../store/keys.js";
import { providerIds } from "../../../types.js";
import type { ProviderId } from "../../../types.js";
import type { AppServices } from "../../bootstrap/composition-root.js";
import { isSubagentSession } from "../../agents/subagent-session.js";
import { redactSecrets } from "../../../llm/provider.js";
import { pickAuthMethod as pickOption } from "../keys/auth-picker.js";
import { modelPickerDetails } from "./model-details.js";

async function pickApi(services: AppServices): Promise<CustomProviderApi | undefined> {
  const api = await pickOption(services, {
    title: "New custom provider · 3 of 6 · API type",
    options: [
      { value: "chat-completions", label: "OpenAI Chat Completions", description: "/chat/completions" },
      { value: "responses", label: "OpenAI Responses", description: "/responses" },
      { value: "anthropic-messages", label: "Anthropic Messages", description: "/messages" },
    ],
  });
  if (api === "chat-completions" || api === "responses" || api === "anthropic-messages") return api;
  return undefined;
}

async function discoverOptions(services: AppServices, def: CustomProviderDef, apiKey: string) {
  const provider = materializeCustomProvider(def);
  const auth = { apiKey: apiKey || undefined };
  const toast = services.toast.info(`fetching ${def.displayName} models…`, { key: "model-fetch", sticky: true });
  try {
    const models = await provider.listModels?.(auth);
    if (!models?.length) return [];
    const options = async () => models.map((value) => ({
      value, label: value, description: modelPickerDetails(provider.id, value),
    }));
    return await (provider.withModelMetadata?.(models[0]!, auth, undefined, options) ?? options());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const detail = redactSecrets(apiKey ? message.replaceAll(apiKey, "[redacted]") : message);
    services.session.notice("warn", `could not fetch models from ${def.displayName}: ${detail} · you can set one manually with /model <name>`);
    return [];
  } finally {
    services.toast.dismiss(toast);
  }
}

async function pickModel(services: AppServices, def: CustomProviderDef, apiKey: string) {
  const options = await discoverOptions(services, def, apiKey);
  if (options.length) {
    return pickOption(services, {
      title: `Models · ${def.displayName} · live`,
      twoLine: options.some((option) => Boolean(option.description)),
      options,
    });
  }
  return services.overlay.openSecret({
    title: "New custom provider · 6 of 6 · default model",
    prompt: `Model discovery is unavailable or returned no models. Enter the default model id for ${def.displayName} (you can change it later with /model <name>):`,
    reveal: true,
  });
}

export async function addCustomProviderFlow(services: AppServices): Promise<void> {
  services.overlay.close();
  const cancel = () => services.session.notice("info", "cancelled · provider unchanged");
  const existing = [...providerIds, ...getCustomProviders().map((d) => d.id)];
  const idAnswer = await services.overlay.openSecret({
    title: "New custom provider · 1 of 6 · id",
    prompt: "Enter a short id (lowercase, a-z 0-9 and hyphens, e.g. myllm). This is how clai names the provider internally.",
    reveal: true,
  });
  if (!idAnswer?.trim()) return cancel();
  const id = normalizeCustomProviderId(idAnswer, existing);
  if (!id) {
    services.session.notice("info", `"${idAnswer.trim()}" is not a unique provider id (use lowercase a-z 0-9 hyphens)`);
    return;
  }
  const nameAnswer = await services.overlay.openSecret({
    title: "New custom provider · 2 of 6 · name",
    prompt: `Enter a display name for "${id}" (shown in pickers), e.g. My LLM Gateway:`,
    reveal: true,
  });
  if (nameAnswer === undefined) return cancel();
  const displayName = nameAnswer.trim() || id;
  const api = await pickApi(services);
  if (!api) return cancel();
  const urlAnswer = await services.overlay.openSecret({
    title: "New custom provider · 4 of 6 · base URL",
    prompt: `Paste the base URL for ${displayName}. e.g. https://api.example.com/v1`,
    reveal: true,
  });
  if (!urlAnswer?.trim()) return cancel();
  const baseUrl = normalizeCustomBaseUrl(urlAnswer);
  if (!baseUrl) {
    services.session.notice("warn", "Invalid base URL · use an HTTP(S) URL without credentials, query or fragment.");
    return;
  }
  const keyAnswer = await services.overlay.openSecret({
    title: "New custom provider · 5 of 6 · API key",
    prompt: `Enter the API key / bearer token for ${displayName} (input hidden). Leave blank to skip and set it later with /set ${id}.`,
  });
  if (keyAnswer === undefined) return cancel();
  const apiKey = keyAnswer.trim();
  const draft = { id, displayName, baseUrl, defaultModel: "", api };
  const defaultModel = (await pickModel(services, draft, apiKey))?.trim();
  if (!defaultModel) return cancel();
  const def: CustomProviderDef = { ...draft, defaultModel };
  addCustomProvider(def);
  invalidateCustomProviderCache(id);
  if (apiKey) {
    await setProviderSecret(id as ProviderId, apiKey);
  }
  setProviderModel(id as ProviderId, defaultModel);
  if (!isSubagentSession(services.session)) setDefaultProvider(id as ProviderId);
  services.session.setProvider(id as ProviderId);
  services.session.setModel(defaultModel);
  services.overlay.close();
  services.session.notice(
    "info",
    `added custom provider ${displayName} (${id}) · model → ${defaultModel}${apiKey ? "" : " · no key set (use /set " + id + " <key>)"}`,
  );
}

export async function removeCustomProviderFlow(services: AppServices): Promise<void> {
  services.overlay.close();
  const custom = getCustomProviders();
  if (custom.length === 0) {
    services.session.notice("info", "no custom providers to remove");
    return;
  }
  const config = getConfig();
  const activeProvider = services.session.getState().provider ?? config.defaultProvider;

  const picked = await new Promise<string | undefined>((resolve) => {
    const opened = services.overlay.openPicker(
      {
        title: "Remove custom provider",
        options: custom.map((def) => ({
          value: def.id,
          label: def.id,
          description: `${def.displayName} · ${def.baseUrl}`,
          active: def.id === activeProvider,
        })),
      },
      (value) => resolve(value),
    );
    if (!opened) resolve(undefined);
  });
  services.overlay.close();
  if (!picked) {
    services.session.notice("info", "cancelled · nothing removed");
    return;
  }

  const def = custom.find((d) => d.id === picked);
  const displayName = def?.displayName ?? picked;

  const confirmed = await services.overlay.openConfirm({
    kind: "reset",
    prompt: `Remove custom provider "${displayName}" (${picked})?\n\nThis deletes its definition, all stored API keys, and the per-provider model + endpoint overrides. This cannot be undone.`,
  });
  services.overlay.close();
  if (!confirmed) {
    services.session.notice("info", "cancelled · nothing removed");
    return;
  }

  removeCustomProvider(picked);
  try {
    await unsetProviderSecret(picked as ProviderId);
  } catch {
  }
  const providerModels = { ...getConfig().providerModels };
  delete providerModels[picked as ProviderId];
  const providerEndpoints = { ...getConfig().providerEndpoints };
  delete providerEndpoints[picked as ProviderId];
  updateConfig({ providerModels, providerEndpoints });
  invalidateCustomProviderCache(picked);

  if (picked === activeProvider || picked === config.defaultProvider) {
    const fallback = "nvidia" as ProviderId;
    setDefaultProvider(fallback);
    services.session.setProvider(fallback);
    services.session.setModel(getProviderModel(fallback));
    services.session.notice(
      "info",
      `removed custom provider ${displayName} (${picked}) · switched to ${fallback}`,
    );
  } else {
    services.session.notice(
      "info",
      `removed custom provider ${displayName} (${picked})`,
    );
  }
}

import type { CommandInvocation } from "../../../app/commands/command.js";
import { clearReasoningRejection, displayReasoningEfforts, effectiveThinkingEffort, liveEffortsUnpublished, modelCatalogFacts, modelReasoningEvidence, modelReasoningIsMandatory, modelSupportsThinking, routeReasoningIsMandatory } from "../../../llm/capabilities.js";
import { getConfig, getExaSearchType, getProviderModel, setActiveSearchProvider, setExaSearchType } from "../../../store/config.js";
import { saveSessionModel as saveSessionThinking } from "../../../store/session-model.js";
import { isGrokProvider, type GrokProviderId } from "../../../llm/grok-family.js";
import { listProviderModels } from "../../../llm/model-discovery.js";
import { gateways, mapGateways, type GatewayId } from "../../../llm/gateways/registry.js";
import { customDefinitionFor, usesLiveCatalog } from "../../../llm/custom-profile-resolver.js";
import { CEILING_LADDER, hasMainEffortKnowledge, mainEffortVerdict, resolvedMainEffort } from "../../../llm/main-effort-discovery.js";
import { WIRE_EFFORT_SCALE } from "../../../llm/reasoning-controls.js";
import { getSearchProviderKey, setSecret } from "../../../store/keys.js";
import { assertSearchProvider, searchProviders } from "../../../tools/web/providers/provider.js";
import { asExaSearchType, exaSearchTypeDescriptions, exaSearchTypes, searchProviderIds } from "../../../tools/web/types.js";
import type { ExaSearchType, SearchProviderId } from "../../../tools/web/types.js";
import type { ProviderId, ReasoningEffort, ReasoningPreference } from "../../../types.js";
import type { AppServices } from "../../bootstrap/composition-root.js";
import { isSubagentSession } from "../../agents/subagent-session.js";
import type { PickerOption } from "../../rendering/picker-filter.js";

const REASONING_DESCRIPTIONS: Record<string, string> = {
  off: "disable reasoning",
  minimal: "lowest latency",
  low: "light reasoning",
  medium: "balanced",
  high: "deep reasoning",
  xhigh: "maximum depth",
  max: "highest supported depth (falls back if rejected)",
};

const ULTRA_DESCRIPTION = "highest effort this model supports + orchestration · costs more";
const ULTRA_HACKER_DESCRIPTION = "highest effort this model supports + hacker multi-agent orchestration (recon → testers → reviewer → validator → reporters) · costs more";
const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const EFFORT_USAGE = "usage: /effort [on|off|minimal|low|medium|high|xhigh|max|ultra]";

export function handleSearch(services: AppServices, invocation: CommandInvocation): void {
  const args = invocation.args.trim();
  if (args) {
    const parts = args.split(/\s+/);
    const providerArg = parts[0]!;
    if (providerArg.toLowerCase() === "exa" && parts.length > 1) {
      const type = asExaSearchType(parts.slice(1).join(" "));
      if (!type) {
        services.session.notice(
          "warn",
          `unknown exa search type: ${parts.slice(1).join(" ")} · options: ${exaSearchTypes.join(", ")}`,
        );
        return;
      }
      void activateExaWithType(services, type);
      return;
    }
    try {
      void activateSearchProvider(services, assertSearchProvider(providerArg));
    } catch {
      services.session.notice("warn", `unknown search provider: ${providerArg}`);
    }
    return;
  }
  const active = getConfig().activeSearchProvider;
  const exaType = getExaSearchType();
  const options: PickerOption[] = searchProviderIds.map((id) => {
    const adapter = searchProviders[id];
    const keyNote = adapter?.needsApiKey
      ? `${adapter.displayName} · API key required`
      : `${adapter?.displayName ?? id} · keyless`;
    return {
      value: id,
      label: id === active ? `${id} · active` : id,
      description: id === "exa" ? `${keyNote} · type: ${exaType}` : keyNote,
    };
  });
  services.overlay.openPicker({ title: "Search providers", options }, (value) => {
    void activateSearchProvider(services, assertSearchProvider(value));
  });
}

async function activateSearchProvider(services: AppServices, next: SearchProviderId): Promise<void> {
  const adapter = searchProviders[next];
  if (adapter?.needsApiKey) {
    const current = await getSearchProviderKey(next);
    if (!current.value) {
      services.overlay.close();
      const key = await services.overlay.openSecret({
        title: `${next} search API key`,
        prompt: `No API key is configured for ${adapter.displayName}. Enter it now to use this search provider.`,
      });
      if (!key) return;
      await setSecret("search", next, key);
    }
  }
  setActiveSearchProvider(next);
  services.overlay.close();
  services.session.notice("info", `search provider → ${next}`);
  if (next === "exa") openExaSearchTypePicker(services);
}

function openExaSearchTypePicker(services: AppServices): void {
  const current = getExaSearchType();
  const options: PickerOption[] = exaSearchTypes.map((type) => ({
    value: type,
    label: type === current ? `${type} · active` : type,
    description: exaSearchTypeDescriptions[type],
    active: type === current,
  }));
  services.overlay.openPicker({ title: "Exa search type", options }, (value) => {
    const type = asExaSearchType(value);
    if (type) applyExaSearchType(services, type);
    services.overlay.close();
  });
}

async function activateExaWithType(
  services: AppServices,
  type: ExaSearchType,
): Promise<void> {
  if (getConfig().activeSearchProvider !== "exa") {
    await activateSearchProvider(services, "exa");
  }
  applyExaSearchType(services, type);
}

function applyExaSearchType(services: AppServices, type: ExaSearchType): void {
  setExaSearchType(type);
  services.session.notice("info", `exa search type → ${type}`);
}

function shownEffort(provider: ProviderId, model: string, current: ReasoningPreference): string {
  const effective = effectiveThinkingEffort(provider, model, current);
  if (effective) return effective === "none" ? "off" : effective;
  return current.enabled && liveEffortsUnpublished(provider, model) ? current.effort : "off";
}

function offersUltra(provider: ProviderId, values: readonly string[]): boolean {
  return provider !== "subq" && values.some((value) => EFFORT_LEVELS.includes(value));
}

function reasoningOptions(provider: ProviderId, model: string, values: readonly string[], current: ReasoningPreference, hacker = false): PickerOption[] {
  const showUltra = offersUltra(provider, values);
  const usesUltra = showUltra && current.enabled && current.ultra;
  const activeEffort = usesUltra ? "ultra" : shownEffort(provider, model, current);
  const descriptions: Readonly<Record<string, string>> = { ...REASONING_DESCRIPTIONS, on: "enable reasoning", ultra: hacker ? ULTRA_HACKER_DESCRIPTION : ULTRA_DESCRIPTION };
  return (showUltra ? [...values, "ultra"] : values).map((value) => ({
    value,
    label: value,
    description: descriptions[value] ?? "",
    active: value === "on" ? current.enabled : value === activeEffort,
    ...(value === "ultra" ? { icon: "✦", effect: "ultra" as const } : {}),
  }));
}

type RefreshingEffortProvider = GatewayId | GrokProviderId | "meta" | "subq" | "antigravity" | "opencode-go";

const REFRESHING_EFFORT_LABELS: Readonly<Record<RefreshingEffortProvider, string>> = {
  ...mapGateways((id) => gateways[id].displayName),
  grok: "Grok",
  supergrok: "Grok subscription",
  meta: "Meta Model API",
  subq: "SubQ",
  antigravity: "Antigravity",
  "opencode-go": "OpenCode Go",
};

export function handleReasoning(services: AppServices, invocation: CommandInvocation): void | Promise<void> {
  const state = services.session.getState();
  const provider = state.provider ?? getConfig().defaultProvider;
  if (usesLiveCatalog(provider) || isGrokProvider(provider) || provider === "meta" || provider === "subq" || provider === "antigravity" || provider === "opencode-go") {
    const model = state.model ?? getProviderModel(provider);
    if (usesLiveCatalog(provider) || isGrokProvider(provider) || !modelCatalogFacts(provider, model)) return refreshEffortPicker(services, invocation, provider, model);
    return showReasoningPicker(services, invocation, provider, model);
  }
  showReasoningPicker(services, invocation, provider, state.model ?? "");
}

function effortProviderLabel(provider: ProviderId): string {
  const labels: Partial<Record<ProviderId, string>> = REFRESHING_EFFORT_LABELS;
  return customDefinitionFor(provider)?.displayName ?? labels[provider] ?? provider;
}

async function refreshEffortPicker(services: AppServices, invocation: CommandInvocation, provider: ProviderId, model: string): Promise<void> {
  await listProviderModels(provider).catch(() => {
    services.session.notice("warn", `Could not refresh ${effortProviderLabel(provider)} model capabilities · using known information`);
  });
  const current = services.session.getState();
  if ((current.provider ?? getConfig().defaultProvider) !== provider || (current.model ?? getProviderModel(provider)) !== model) return;
  showReasoningPicker(services, invocation, provider, model);
}

function warnsOnUnlistedEffort(provider: ProviderId): boolean {
  return usesLiveCatalog(provider) || (provider !== "meta" && Object.hasOwn(REFRESHING_EFFORT_LABELS, provider));
}

function effortWarning(provider: ProviderId, values: readonly string[], value: string): string | undefined {
  if (values.includes(value) || (value === "ultra" && offersUltra(provider, values))) return undefined;
  if (!warnsOnUnlistedEffort(provider)) return undefined;
  const label = isGrokProvider(provider) ? "Grok" : effortProviderLabel(provider);
  if (values.length) return `Supported ${label} efforts: ${values.join(", ")}`;
  return usesLiveCatalog(provider)
    ? `${label} reported no effort levels for this model. Try /model refresh.`
    : `This ${label} model has no adjustable effort controls.`;
}

function showReasoningPicker(services: AppServices, invocation: CommandInvocation, provider: ProviderId, model: string): void {
  const values = reasoningOptionValues(provider, model);
  if (invocation.args) {
    const arg = invocation.args.trim().toLowerCase();
    const value = (usesLiveCatalog(provider) || isGrokProvider(provider)) && arg === "none" ? "off" : arg;
    const warning = liveEffortsUnpublished(provider, model) ? undefined : effortWarning(provider, values, value);
    if (warning) {
      services.session.notice("warn", warning);
      return;
    }
    applyReasoning(services, value);
    return;
  }
  const options = reasoningOptions(provider, model, values, services.session.getState().thinking, services.session.identity === "hacker")
    .filter((option) => option.value !== "ultra" || !isSubagentSession(services.session));
  if (options.length === 0) {
    const detail = usesLiveCatalog(provider) || Object.hasOwn(REFRESHING_EFFORT_LABELS, provider) ? "has no advertised effort controls · try /model refresh" : "uses reasoning without adjustable effort controls";
    services.session.notice("info", `${provider}/${model} ${detail}`);
    return;
  }
  services.overlay.openPicker(
    { title: reasoningPickerTitle(provider, model), options },
    (value) => {
      applyReasoning(services, value);
      services.overlay.close();
    },
  );
}

function pickerReasoningCatalog(provider: ProviderId, model: string) {
  if (provider === "cline" || provider === "meta" || provider === "sarvam" || provider === "opencode-go") {
    return modelCatalogFacts(provider, model)?.reasoning;
  }
  return undefined;
}

function reasoningToggleOptions(provider: ProviderId, accepted: readonly string[], published: ReturnType<typeof pickerReasoningCatalog>): readonly string[] | undefined {
  if (provider === "sarvam" && accepted.every((effort) => effort === "none") && published?.supported !== false) {
    return published?.mandatory ? [] : ["off", "on"];
  }
  if (published?.supported === true && accepted.length === 0) return published.mandatory === false ? ["off", "on"] : [];
  return undefined;
}

function adjustableEffortOptions(provider: ProviderId, accepted: readonly string[], supportsThinking: boolean): readonly string[] | undefined {
  const scale = Object.keys(REASONING_DESCRIPTIONS).filter((value) => value !== "off");
  if (accepted.length) return scale.filter((value) => accepted.includes(value));
  if (provider === "meta") return undefined;
  if (provider === "mistral") return supportsThinking ? undefined : [];
  return scale;
}

function catalogOptionValues(provider: ProviderId, model: string, accepted: readonly string[]): readonly string[] {
  const values = liveEffortsUnpublished(provider, model)
    ? probedOptionValues(provider, model, accepted)
    : accepted.map((effort) => effort === "none" ? "off" : effort);
  return values.filter((effort) => effort in REASONING_DESCRIPTIONS);
}

function probedOptionValues(provider: ProviderId, model: string, accepted: readonly string[]): readonly string[] {
  const advertised = accepted.filter((effort) => effort !== "none");
  const levels = advertised.length && !hasMainEffortKnowledge(provider, model)
    ? advertised
    : WIRE_EFFORT_SCALE.filter((effort) => effort !== "none" && (mainEffortVerdict(provider, model, effort) ?? CEILING_LADDER.includes(effort)));
  const canDisable = !routeReasoningIsMandatory(provider, model) && mainEffortVerdict(provider, model, "none") !== false;
  return canDisable ? ["off", ...levels] : levels;
}

export function reasoningOptionValues(provider: ProviderId, model: string): readonly string[] {
  if (provider === "opencode-go") {
    const facts = modelCatalogFacts(provider, model);
    const published = facts?.reasoning;
    if (!published) return [];
    if (published.supported === false) return ["off"];
    const accepted = (displayReasoningEfforts(provider, model) ?? []).filter((effort) => effort !== "none");
    if (accepted.length > 0) {
      const mandatory = familyReasoningIsMandatory(provider, model, published) || routeReasoningIsMandatory(provider, model);
      return mandatory ? accepted : ["off", ...accepted];
    }
    if (facts?.wireApi === "anthropic-messages" || facts?.wireApi === "gemini-generate-content") {
      if (published.budget) return ["off", "high", "max"];
      if (published.toggle === true) return ["off", "on"];
    }
    return [];
  }
  const accepted = displayReasoningEfforts(provider, model) ?? [];
  if (provider === "subq") return accepted;
  if (usesLiveCatalog(provider) || isGrokProvider(provider)) return catalogOptionValues(provider, model, accepted);
  const supportsThinking = modelSupportsThinking(provider, model);
  const evidence = modelReasoningEvidence(provider, model);
  if (provider === "antigravity" && !supportsThinking) return [];
  if (!supportsThinking && evidence !== "unknown" && evidence !== "rejected") return ["off"];
  const published = pickerReasoningCatalog(provider, model);
  const toggles = reasoningToggleOptions(provider, accepted, published);
  if (toggles) return toggles;
  const efforts = adjustableEffortOptions(provider, accepted, supportsThinking);
  if (!efforts) return [];
  const mandatory = familyReasoningIsMandatory(provider, model, published) || routeReasoningIsMandatory(provider, model);
  return mandatory ? efforts : ["off", ...efforts];
}

function familyReasoningIsMandatory(
  provider: ProviderId,
  model: string,
  published: { readonly mandatory?: boolean | undefined } | undefined,
): boolean {
  if (provider === "antigravity") return true;
  if (mainEffortVerdict(provider, model, "none") === true) return false;
  const facts = published ?? (provider === "river" ? modelCatalogFacts(provider, model)?.reasoning : undefined);
  return facts?.mandatory !== false && modelReasoningIsMandatory(model);
}

function reasoningPickerTitle(provider: ProviderId, model: string): string {
  if (usesLiveCatalog(provider)) {
    const source = liveEffortsUnpublished(provider, model) ? "checked on use" : "via catalog";
    return `Reasoning · ${effortProviderLabel(provider)} · ${source}`;
  }
  const evidence = modelReasoningEvidence(provider, model);
  const published = pickerReasoningCatalog(provider, model);
  const status =
    familyReasoningIsMandatory(provider, model, published) || routeReasoningIsMandatory(provider, model)
      ? "always on"
      : evidence === "rejected"
        ? "previously rejected — picking a level retries it"
        : modelSupportsThinking(provider, model)
          ? "supported"
          : "model may ignore it";
  return `Reasoning · ${status} · via ${evidence}`;
}

function applyReasoning(services: AppServices, value: string): void {
  const lower = value.toLowerCase();
  if (lower === "ultra") {
    applyUltra(services);
    return;
  }
  if (/^(on|enable|true)$/.test(lower)) {
    clearRouteReasoningRejection(services);
    const leftUltra = leaveUltra(services, { enabled: true });
    persistSessionThinking(services);
    services.session.notice("info", `thinking → ${services.session.getState().thinking.effort}${leftUltra}`);
    return;
  }
  if (["off", "none", "disable", "false"].includes(lower)) {
    const leftUltra = leaveUltra(services, { enabled: false });
    persistSessionThinking(services);
    services.session.notice("info", `thinking → off${leftUltra}`);
    return;
  }
  if (EFFORT_LEVELS.includes(lower)) {
    const effort = lower as ReasoningEffort;
    clearRouteReasoningRejection(services);
    const leftUltra = leaveUltra(services, { enabled: true, effort });
    persistSessionThinking(services);
    services.session.notice("info", `thinking → ${effort}${leftUltra}`);
    warnUnacceptedEffort(services, effort);
    return;
  }
  services.session.notice("warn", EFFORT_USAGE);
}

function applyUltra(services: AppServices): void {
  if (isSubagentSession(services.session)) {
    services.session.notice("warn", "Ultra turns on orchestration, which only the main agent can use · Try /effort max");
    return;
  }
  const provider = services.session.getState().provider ?? getConfig().defaultProvider;
  const model = services.session.getState().model ?? "";
  clearRouteReasoningRejection(services);
  const orchestration = services.session.subagents.enabled;
  services.session.setSessionThinking({ enabled: true, effort: "max", ultra: true });
  persistSessionThinking(services);
  const resolved = model ? effectiveThinkingEffort(provider, model, services.session.getState().thinking) : undefined;
  const effort = resolved && resolved !== "none" && hasKnownEffortCeiling(provider, model)
    ? resolved
    : "highest that works";
  services.session.notice(
    "info",
    `thinking → ultra · ${effort}${model ? ` for ${provider}/${model}` : ""} · orchestration ${orchestration ? "stays on" : "on"}`,
  );
  services.session.notice(
    "warn",
    "Ultra uses the deepest reasoning and lets the agent run subagents in parallel, so turns cost noticeably more tokens. Pick another level to switch it off.",
  );
}

function leaveUltra(services: AppServices, patch: { enabled: boolean; effort?: ReasoningEffort }): string {
  const current = services.session.getState().thinking;
  const wasUltra = current.ultra === true;
  const disabled = services.session.setSessionThinking({ effort: current.effort, ...patch });
  if (!wasUltra) return "";
  return disabled ? " · ultra off, orchestration off" : " · ultra off";
}

function hasKnownEffortCeiling(provider: ProviderId, model: string): boolean {
  if (liveEffortsUnpublished(provider, model)) return resolvedMainEffort(provider, model, "max") !== undefined;
  return (displayReasoningEfforts(provider, model)?.length ?? 0) > 0 || hasMainEffortKnowledge(provider, model);
}

function persistSessionThinking(services: AppServices): void {
  const state = services.session.getState();
  if (isSubagentSession(services.session) || !services.session.isPromptHistoryEnabled()) return;
  void saveSessionThinking(services.session.sessionId, {
    ...(state.provider ? { provider: state.provider } : {}),
    ...(state.model ? { model: state.model } : {}),
    thinking: state.thinking,
  }).catch(() => undefined);
  void services.session.persistNow().catch(() => undefined);
}

function clearRouteReasoningRejection(services: AppServices): void {
  const provider = services.session.getState().provider ?? getConfig().defaultProvider;
  const model = services.session.getState().model ?? "";
  if (!model) return;
  clearReasoningRejection(provider, model);
}

function warnUnacceptedEffort(services: AppServices, effort: ReasoningEffort): void {
  const provider = services.session.getState().provider ?? getConfig().defaultProvider;
  const model = services.session.getState().model ?? "";
  if (!model) return;
  const accepted = displayReasoningEfforts(provider, model) ?? [];
  if (accepted.length === 0 || accepted.includes(effort)) return;
  if (hasMainEffortKnowledge(provider, model) &&
      !modelCatalogFacts(provider, model)?.reasoning?.supportedEfforts &&
      resolvedMainEffort(provider, model, effort) === undefined) {
    services.session.notice("info", `${provider}/${model} has not verified ${effort} yet — the next request will check it`);
    return;
  }
  services.session.notice(
    "warn",
    `${provider}/${model} advertises ${accepted.join(", ")} — ${effort} will be mapped to the nearest of those`,
  );
}

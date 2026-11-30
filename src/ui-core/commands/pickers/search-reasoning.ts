import type { CommandInvocation } from "../../../app/commands/command.js";
import { clearReasoningRejection, displayReasoningEfforts, effectiveThinkingEffort, modelCatalogFacts, modelReasoningEvidence, modelReasoningIsMandatory, modelSupportsThinking, routeReasoningIsMandatory } from "../../../llm/capabilities.js";
import { getConfig, getExaSearchType, setActiveSearchProvider, setExaSearchType, setThinking } from "../../../store/config.js";
import { saveSessionModel as saveSessionThinking } from "../../../store/session-model.js";
import { hasMainEffortKnowledge, resolvedMainEffort } from "../../../llm/main-effort-discovery.js";
import { getSearchProviderKey, setSecret } from "../../../store/keys.js";
import { assertSearchProvider, searchProviders } from "../../../tools/web/providers/provider.js";
import { asExaSearchType, exaSearchTypeDescriptions, exaSearchTypes, searchProviderIds } from "../../../tools/web/types.js";
import type { ExaSearchType, SearchProviderId } from "../../../tools/web/types.js";
import type { ProviderId, ReasoningEffort } from "../../../types.js";
import type { AppServices } from "../../bootstrap/composition-root.js";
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

export function handleReasoning(services: AppServices, invocation: CommandInvocation): void {
  if (invocation.args) {
    applyReasoning(services, invocation.args.trim());
    return;
  }
  const current = getConfig().thinking;
  const provider = services.session.getState().provider ?? getConfig().defaultProvider;
  const model = services.session.getState().model ?? "";
  const effective = effectiveThinkingEffort(provider, model, current);
  const activeEffort = current.enabled && current.ultra ? "ultra" : effective === "none" ? "off" : effective ?? "off";
  const values = reasoningOptionValues(provider, model);
  const options: PickerOption[] = [...values, ...(values.some((value) => EFFORT_LEVELS.includes(value)) ? ["ultra"] : [])].map((value) => ({
    value,
    label: value,
    description: value === "on" ? "enable reasoning" : value === "ultra" ? ULTRA_DESCRIPTION : REASONING_DESCRIPTIONS[value] ?? "",
    active: value === "on" ? current.enabled : value === activeEffort,
    ...(value === "ultra" ? { icon: "✦", effect: "ultra" as const } : {}),
  }));
  if (options.length === 0) {
    services.session.notice("info", `${provider}/${model} uses reasoning without adjustable effort controls`);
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

export function reasoningOptionValues(
  provider: ProviderId,
  model: string,
): readonly string[] {
  const scale = Object.keys(REASONING_DESCRIPTIONS).filter(
    (value) => value !== "off",
  );
  const evidence = modelReasoningEvidence(provider, model);
  if (
    !modelSupportsThinking(provider, model) &&
    evidence !== "unknown" &&
    evidence !== "rejected"
  ) {
    return ["off"];
  }
  const accepted = displayReasoningEfforts(provider, model) ?? [];
  const published = provider === "cline" || provider === "meta" || provider === "sarvam"
    ? modelCatalogFacts(provider, model)?.reasoning
    : undefined;
  if (provider === "sarvam" && accepted.every((effort) => effort === "none") && published?.supported !== false) {
    if (published?.mandatory) return [];
    return ["off", "on"];
  }
  if (published?.supported === true && accepted.length === 0) {
    return published.mandatory === false ? ["off", "on"] : [];
  }
  if (
    accepted.length === 0 && (provider === "meta" ||
      (provider === "mistral" && modelSupportsThinking(provider, model)))
  ) {
    return [];
  }
  const efforts =
    accepted.length > 0 || provider === "mistral"
      ? scale.filter((value) => accepted.includes(value))
      : scale;
  return familyReasoningIsMandatory(provider, model, published) ||
    routeReasoningIsMandatory(provider, model)
    ? efforts
    : ["off", ...efforts];
}

function familyReasoningIsMandatory(
  provider: ProviderId,
  model: string,
  published: { readonly mandatory?: boolean | undefined } | undefined,
): boolean {
  const facts = published ?? (provider === "river" ? modelCatalogFacts(provider, model)?.reasoning : undefined);
  return facts?.mandatory !== false && modelReasoningIsMandatory(model);
}

function reasoningPickerTitle(provider: ProviderId, model: string): string {
  const evidence = modelReasoningEvidence(provider, model);
  const published = provider === "cline" || provider === "meta" || provider === "sarvam"
    ? modelCatalogFacts(provider, model)?.reasoning
    : undefined;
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
    services.session.notice("info", `thinking → ${getConfig().thinking.effort}${leftUltra}`);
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
  const provider = services.session.getState().provider ?? getConfig().defaultProvider;
  const model = services.session.getState().model ?? "";
  clearRouteReasoningRejection(services);
  setThinking({ enabled: true, effort: "max", ultra: true });
  const orchestration = services.session.subagents.enabled;
  services.session.setUltraOrchestration(true);
  persistSessionThinking(services);
  const resolved = model ? effectiveThinkingEffort(provider, model, getConfig().thinking) : undefined;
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
  const wasUltra = getConfig().thinking.ultra === true;
  setThinking({ ...patch, ultra: false });
  if (!wasUltra) return "";
  return services.session.setUltraOrchestration(false) ? " · ultra off, orchestration off" : " · ultra off";
}

function hasKnownEffortCeiling(provider: ProviderId, model: string): boolean {
  return (displayReasoningEfforts(provider, model)?.length ?? 0) > 0 || hasMainEffortKnowledge(provider, model);
}

function persistSessionThinking(services: AppServices): void {
  const state = services.session.getState();
  void saveSessionThinking(services.session.sessionId, {
    ...(state.provider ? { provider: state.provider } : {}),
    ...(state.model ? { model: state.model } : {}),
    thinking: { ...getConfig().thinking },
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

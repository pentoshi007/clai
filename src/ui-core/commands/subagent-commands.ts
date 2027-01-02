import type { CommandInvocation } from "../../app/commands/command.js";
import type { AppServices } from "../bootstrap/composition-root.js";
import { getConfig, getSubagentModelChain, updateConfig } from "../../store/config.js";
import { resolveSubagentStrategy, subagentStrategySetting, type SubagentStrategySetting } from "../../agent/subagents/strategy.js";
import { subagentContextLimit } from "../../agent/subagents/context-limit.js";
import { openSubagentModelEditor } from "./subagent-models-editor.js";
import { DEFAULT_SUBAGENT_CAPACITY, MAX_SUBAGENT_CAPACITY, type SubagentIntegrateAction, type SubagentRun, type SubagentStatus } from "../../agent/subagents/types.js";
import { HACKER_ROLE_DEFAULTS, HACKER_ROLES } from "../../agent/subagents/hacker-types.js";
import type { PickerOption, PickerOptionTone } from "../rendering/picker-filter.js";
import {
  isLiveSubagentRun,
  subagentRunTags,
  watchSubagents,
} from "../rendering/subagent-source.js";
import { subagentDurationLabel } from "../rendering/duration.js";
import { MAIN_AGENT_ID } from "../agents/agent-id.js";
import { subagentRoute } from "../agents/subagent-session.js";
import { SUBAGENT_STOP_NOTICE } from "../agents/subagent-stop-notice.js";

const STATUS_ICON: Readonly<Record<SubagentStatus, { readonly icon: string; readonly tone: PickerOptionTone }>> = {
  running: { icon: "⟳", tone: "warn" },
  stopping: { icon: "⊗", tone: "warn" },
  completed: { icon: "✓", tone: "success" },
  partial: { icon: "◐", tone: "success" },
  paused: { icon: "Ⅱ", tone: "warn" },
  stopped: { icon: "■", tone: "success" },
  error: { icon: "✗", tone: "error" },
};

type OrchestrationManager = AppServices["session"]["subagents"];

export function compactSubagent(services: AppServices, run: SubagentRun): void {
  const current = services.session.subagents.requestCompaction(run.id);
  services.session.notice("info", isLiveSubagentRun(current)
    ? "Compaction requested · waiting for the active step to finish"
    : `Compacted ${current.title} · ~${current.contextTokens?.toLocaleString("en-US")} history tokens`);
}

export function showSubagentContext({ session }: AppServices, run: SubagentRun): void {
  const { provider, model } = subagentRoute(run);
  const tokens = (value: number): string => value.toLocaleString("en-US");
  const used = run.contextTokens ? `~${tokens(run.contextTokens)} tokens (estimate)` : "size unknown until the agent runs";
  const limit = `limit ${tokens(subagentContextLimit(provider, model, run.contextLimitTokens))}${run.contextLimitTokens === undefined ? "" : " (custom)"}`;
  session.notice("info", `context: ${used} · ${limit}`);
}

const ORCHESTRATION_EFFECT = {
  on: "the main agent may delegate independent research and isolated implementation work; /subagents opens their views",
  off: "subagent tools are disabled; active children stop and new starts or restarts are blocked",
} as const;

const orchestrationNotice = (enabled: boolean): string =>
  `Orchestration ${enabled ? "on" : "off"} · ${ORCHESTRATION_EFFECT[enabled ? "on" : "off"]}`;

const STRATEGY_DESCRIPTION: Record<SubagentStrategySetting, string> = {
  auto: "peer when subagents run your model, tiered when they run a different one",
  peer: "children own independent tasks while the main agent handles the critical path",
  tiered: "the main agent directs focused research or precisely scoped changes",
};

const STRATEGY_REASON = {
  override: "set manually",
  inherited: "subagents follow the session model",
  "same-model": "subagent model matches the main model",
  "different-model": "subagent model differs from the main model",
} as const;

function strategySummary(services: AppServices): string {
  const state = services.session.getState();
  const config = getConfig();
  const provider = state.provider ?? config.defaultProvider;
  const model = state.model ?? config.providerModels[provider] ?? config.defaultModel;
  const resolved = resolveSubagentStrategy({ provider, model }, config);
  return `${resolved.setting === "auto" ? "auto → " : ""}${resolved.strategy} · ${STRATEGY_REASON[resolved.reason]}`;
}

function applyStrategy(services: AppServices, value: SubagentStrategySetting): void {
  updateConfig({ subagentStrategy: value === "auto" ? undefined : value });
  services.session.notice("info", `Orchestration strategy ${value} · ${strategySummary(services)}`);
}

function openStrategyPicker(services: AppServices): void {
  const current = subagentStrategySetting();
  services.overlay.openPicker(
    {
      title: "Orchestration strategy",
      twoLine: true,
      options: (["auto", "peer", "tiered"] as const).map((value) => ({
        value, label: value[0]!.toUpperCase() + value.slice(1), active: current === value,
        icon: current === value ? "●" : "○", tone: current === value ? "success" as const : "muted" as const, description: STRATEGY_DESCRIPTION[value],
      })),
    },
    (value) => {
      services.overlay.close();
      applyStrategy(services, value as SubagentStrategySetting);
    },
  );
}

const orchestrationOptions = (enabled: boolean, services: AppServices): PickerOption[] => {
  const chain = getSubagentModelChain();
  return [
    {
      value: "on",
      label: "On",
      icon: "●",
      tone: "success",
      active: enabled,
      description: "let the main agent delegate research and isolated implementation",
    },
    {
      value: "off",
      label: "Off",
      icon: "○",
      tone: "muted",
      active: !enabled,
      description: "stop active children and block new starts and restarts",
    },
    {
      value: "models",
      label: "Models…",
      icon: "◇",
      tone: "accent",
      description: chain?.entries.length
        ? `${chain.entries[chain.activeIndex]?.provider ?? chain.entries[0]!.provider}/${chain.entries[chain.activeIndex]?.model ?? chain.entries[0]!.model} · ${chain.entries.length - 1} fallback${chain.entries.length === 2 ? "" : "s"}`
        : "not set · subagents follow the session route",
    },
    {
      value: "strategy",
      label: "Strategy…",
      icon: "◇",
      tone: "accent",
      description: strategySummary(services),
    },
    {
      value: "limit",
      label: "Worker limit…",
      icon: "◇",
      tone: "accent",
      description: services.session.subagents.capacity > services.session.subagents.userCapacity
        ? `${services.session.subagents.userCapacity} testers (+${services.session.subagents.capacity - services.session.subagents.userCapacity} headroom) · this session only`
        : `${services.session.subagents.userCapacity} concurrent · this session only`,
    },
  ];
};

function workerLimit(services: AppServices, value?: string): void {
  const { session, overlay } = services;
  const manager = session.subagents;
  if (value !== undefined) {
    const limit = Number(value);
    if (!/^\d+$/.test(value) || limit < 1 || limit > MAX_SUBAGENT_CAPACITY) {
      session.notice("warn", `Choose a worker limit from 1 to ${MAX_SUBAGENT_CAPACITY}: /orchestrator limit <number>`);
      return;
    }
    manager.setCapacity(limit);
    session.notice("info", `Worker limit: ${limit} concurrent this session. Existing work continues.`);
    return;
  }
  overlay.openPicker({
    title: "Concurrent workers · this session",
    options: Array.from({ length: MAX_SUBAGENT_CAPACITY }, (_, index) => {
      const count = index + 1;
      const hint = count === DEFAULT_SUBAGENT_CAPACITY ? " · default" : "";
      return { value: String(count), active: count === manager.userCapacity, label: `${count} worker${count === 1 ? "" : "s"}${hint}` };
    }),
  }, selected => {
    overlay.close();
    if (session.subagents === manager) workerLimit(services, selected);
  });
}

function applyOrchestration(
  services: AppServices,
  manager: OrchestrationManager,
  enabled: boolean,
): void {
  if (services.session.subagents !== manager) return;
  services.session.setOrchestrationEnabled(enabled);
  services.session.notice("info", orchestrationNotice(enabled));
}

function hackerCachePart(services: AppServices): string | undefined {
  const cache = services.session.usageReport?.().latestMainCache;
  if (cache && cache.promptTokens > 0) {
    return `main cache ${Math.round((cache.cachedPromptTokens / cache.promptTokens) * 100)}% (${cache.cachedPromptTokens}/${cache.promptTokens})`;
  }
  return undefined;
}

function hackerSlotText(summary: ReturnType<OrchestrationManager["orchestrationSummary"]>, capacity: number): string {
  const live = summary?.liveChildren ?? 0;
  const free = summary?.freeSlots ?? Math.max(0, capacity - live);
  return `live ${live}/${capacity} · free ${free}`;
}

function hackerStatusBase(summary: ReturnType<OrchestrationManager["orchestrationSummary"]>, state: ReturnType<OrchestrationManager["orchestrationState"]>, manager: OrchestrationManager): string[] {
  const phase = summary?.phase ?? state?.phase ?? "idle";
  return [
    manager.enabled ? `Hacker orchestration · phase ${phase}` : `Hacker orchestration off (solo mode) · phase ${phase}`,
    `active review ${summary?.activeReviewKey ?? state?.activeReviewKey ?? "none"}`,
    `queued ${summary?.queuedReviews ?? 0}`, hackerSlotText(summary, manager.capacity),
    `pending partitions ${summary?.pendingPartitions ?? 0}`, `unvalidated ${summary?.unvalidatedFindings ?? 0}`, `stale reports ${summary?.staleReports ?? 0}`,
  ];
}

function hackerStatus(services: AppServices, manager: OrchestrationManager): string | undefined {
  if (services.session.identity !== "hacker") return undefined;
  const summary = manager.orchestrationSummary();
  const state = manager.orchestrationState();
  const parts = hackerStatusBase(summary, state, manager);
  if (state) parts.push(`epoch ${state.coverageEpoch} · reviewer rounds ${state.reviewerRounds} · findings ${state.findings.length}`);
  parts.push(`role effort ${HACKER_ROLES.map((role) => `${role.replace("hacker_", "")}=${HACKER_ROLE_DEFAULTS[role].effort}`).join(" · ")}`);
  parts.push(hackerCachePart(services) ?? "");
  return parts.filter(Boolean).join(" · ");
}

function showOrchestrationStatus(services: AppServices, manager: OrchestrationManager): void {
  const hacker = hackerStatus(services, manager);
  services.session.notice("info", hacker ?? `${orchestrationNotice(manager.enabled)} · worker limit ${manager.capacity} · strategy ${strategySummary(services)}`);
}

function handleStrategyCommand(services: AppServices, value: string | undefined): void {
  if (value === undefined) openStrategyPicker(services);
  else if (value === "auto" || value === "peer" || value === "tiered") applyStrategy(services, value);
  else services.session.notice("warn", "usage: /orchestrator strategy [auto|peer|tiered]");
}

function applyOrchestrationPickerChoice(services: AppServices, manager: OrchestrationManager, value: string): void {
  services.overlay.close();
  if (value === "models") void openSubagentModelEditor(services);
  else if (value === "strategy") openStrategyPicker(services);
  else if (value === "limit" && services.session.subagents === manager) workerLimit(services);
  else applyOrchestration(services, manager, value === "on");
}

export function handleOrchestration(services: AppServices, invocation: CommandInvocation): void {
  const manager = services.session.subagents;
  const action = invocation.args.trim().toLowerCase();
  if (action === "on" || action === "off") {
    applyOrchestration(services, manager, action === "on");
    return;
  }
  if (action === "status") {
    showOrchestrationStatus(services, manager);
    return;
  }
  const limit = /^limit(?:\s+(.+))?$/.exec(action);
  if (limit) return workerLimit(services, limit[1]);
  const strategy = /^strategy(?:\s+(\S+))?$/.exec(action);
  if (strategy) {
    handleStrategyCommand(services, strategy[1]);
    return;
  }
  if (action === "models") {
    void openSubagentModelEditor(services);
    return;
  }
  if (action !== "") {
    services.session.notice("warn", "usage: /orchestrator [on|off|status|models|limit [1-15]|strategy [auto|peer|tiered]]");
    return;
  }
  services.overlay.openPicker(
    {
      title: `Orchestration · ${manager.enabled ? "on" : "off"}`,
      twoLine: true,
      searchDescription: true,
      options: orchestrationOptions(manager.enabled, services),
    },
    (value) => applyOrchestrationPickerChoice(services, manager, value),
  );
}

type SubagentControl = "send" | "pause" | "stop" | "restart";

const SUBAGENT_USAGE = "usage: /subagents [id|send id <message>|pause id|stop id|restart id|apply id|discard id|rebase id]";
const CHANGE_ACTIONS: ReadonlySet<string> = new Set(["apply", "discard", "rebase"]);
const isChangeAction = (action: string): action is SubagentIntegrateAction => CHANGE_ACTIONS.has(action);

const CONTROL_NOTICE: Readonly<Record<SubagentControl, string>> = {
  send: "Message sent", pause: "Pause requested", stop: "Stop requested", restart: "Restarted",
};

const isControl = (action: string | undefined): action is SubagentControl => action !== undefined && Object.hasOwn(CONTROL_NOTICE, action);

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function controlSubagent({ session }: AppServices, action: SubagentControl, id: string | undefined, message: string): void {
  if (!id || (action === "send") !== Boolean(message)) {
    session.notice("warn", SUBAGENT_USAGE);
    return;
  }
  try {
    const manager = session.subagents;
    if ((action === "send" || action === "restart") && !manager.enabled) throw new Error("Orchestration is off. Use /orchestrator on first.");
    if (!manager.has(id)) throw new Error(`Unknown subagent: ${id}`);
    runControl(session, action, id, message);
  } catch (error) {
    session.notice("warn", errorText(error));
  }
}

function runControl(session: AppServices["session"], action: SubagentControl, id: string, message: string): void {
  if (action === "send") session.messageSubagent(id, message);
  else if (action === "pause") session.pauseSubagent(id);
  else if (action === "stop") return noticeStop(session, id);
  else session.restartSubagent(id);
  session.notice("info", `${CONTROL_NOTICE[action]} · ${id}`);
}

function noticeStop(session: AppServices["session"], id: string): void {
  const notice = SUBAGENT_STOP_NOTICE[session.stopSubagent(id)];
  session.notice(notice.level, `${notice.text} · ${id}`);
}

function resolvedCleanly(integration: SubagentRun["integration"], action: SubagentIntegrateAction): boolean {
  if (action === "rebase") return true;
  if (integration?.status === "applied") return !integration.markers?.length;
  return integration?.status === "direct" && !integration.conflicts?.length;
}

function resolvedNotice(run: SubagentRun, action: SubagentIntegrateAction): string {
  if (action === "rebase") return `${run.title} · resumed to resolve rebase conflicts`;
  const parts = [...subagentRunTags(run).slice(1), run.integration?.detail].filter(Boolean);
  return `${run.title} · ${parts.join(" · ") || run.integration?.status || action}`;
}

function resolveSubagentChanges({ session }: AppServices, action: SubagentIntegrateAction, id: string): void {
  void session.integrateSubagent(id, action).then(
    (run) => session.notice(resolvedCleanly(run.integration, action) ? "info" : "warn", resolvedNotice(run, action)),
    (error: unknown) => session.notice("warn", errorText(error)),
  );
}

function subagentOptions(services: AppServices, manager: OrchestrationManager): PickerOption[] {
  const viewed = services.agents.getSnapshot().id;
  const now = Date.now();
  return [
    {
      value: MAIN_AGENT_ID, label: "Main agent", active: viewed === MAIN_AGENT_ID, icon: "◆", tone: "accent",
      description: "Return to the conversation; all running work continues",
    },
    ...manager.list().map((run): PickerOption => {
      const { provider, model } = subagentRoute(run);
      return {
        value: run.id, label: run.title, active: viewed === run.id, ...STATUS_ICON[run.status],
        description: [
          services.agents.label(run.id), run.status, ...subagentRunTags(run, manager.runningElsewhere(run.id)), subagentDurationLabel(run, now),
          run.id, `attempt ${run.attempt}`, `${provider}/${model}`,
        ].filter(Boolean).join(" · "),
      };
    }),
  ];
}

function openSubagentPicker(services: AppServices): void {
  const { overlay, session } = services;
  const manager = session.subagents;
  const select = (id: string): void => {
    overlay.close();
    if (session.subagents === manager) services.agents.activate(id);
  };
  const options = (): PickerOption[] => subagentOptions(services, manager);
  let shown = options();
  if (!overlay.openPicker({ title: "Agents", twoLine: true, searchDescription: true, preserveSelection: true, options: shown }, select)) return;

  const visible = (): boolean => {
    const state = overlay.getState();
    return state.kind === "picker" && state.onSelect === select;
  };
  const refresh = (): void => {
    if (!visible()) return;
    const next = options();
    if (JSON.stringify(next) === JSON.stringify(shown)) return;
    shown = next;
    overlay.replacePickerOptions(next);
  };
  const disposers = [
    watchSubagents(manager, refresh, () => manager.list().some(isLiveSubagentRun)),
    session.subscribe(() => {
      if (session.subagents === manager) return;
      if (visible()) overlay.close();
      cleanup();
    }),
    overlay.subscribe(() => { if (overlay.getState().kind === "none") cleanup(); }),
  ];
  function cleanup(): void {
    for (const dispose of disposers.splice(0)) dispose();
  }
}

export function handleSubagents(services: AppServices, invocation: CommandInvocation): void {
  const input = invocation.args.trim();
  const [action, id, ...rest] = input.split(/\s+/).filter(Boolean);
  if (!action) return openSubagentPicker(services);
  if (isControl(action)) return controlSubagent(services, action, id, input.replace(/^\S+\s*\S*\s*/, ""));
  if (isChangeAction(action) && id && !rest.length) return resolveSubagentChanges(services, action, id);
  if (id || isChangeAction(action)) {
    services.session.notice("warn", SUBAGENT_USAGE);
    return;
  }
  if (!services.agents.activate(action)) services.session.notice("warn", `Unknown subagent: ${action}`);
}

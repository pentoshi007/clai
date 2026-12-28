import type { CommandInvocation } from "../../app/commands/command.js";
import type { AppServices } from "../bootstrap/composition-root.js";
import { getConfig, getSubagentModelChain, updateConfig } from "../../store/config.js";
import { resolveSubagentStrategy, subagentStrategySetting, type SubagentStrategySetting } from "../../agent/subagents/strategy.js";
import { openSubagentModelEditor } from "./subagent-models-editor.js";
import { DEFAULT_SUBAGENT_CAPACITY, MAX_SUBAGENT_CAPACITY } from "../../agent/subagents/types.js";
import type { PickerOption, PickerOptionTone } from "../rendering/picker-filter.js";
import {
  createSubagentPagerSource,
  formatSubagentRun,
  isLiveSubagentRun,
  subagentAwaitsIntegration,
  subagentRunTags,
  watchSubagents,
} from "../rendering/subagent-source.js";
import { subagentDurationLabel } from "../rendering/duration.js";

export const SUBAGENT_STATUS_ICON: Record<string, { icon: string; tone: PickerOptionTone }> = {
  running: { icon: "⟳", tone: "warn" },
  stopping: { icon: "⊗", tone: "warn" },
  completed: { icon: "✓", tone: "success" },
  partial: { icon: "◐", tone: "warn" },
  paused: { icon: "Ⅱ", tone: "warn" },
  stopped: { icon: "■", tone: "muted" },
  error: { icon: "✗", tone: "error" },
};

type OrchestrationManager = AppServices["session"]["subagents"];

const ORCHESTRATION_EFFECT = {
  on: "the main agent may delegate independent research and isolated implementation work; /subagents inspects live output",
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
      description: `${services.session.subagents.capacity} concurrent · this session only`,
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
      return { value: String(count), active: count === manager.capacity, label: `${count} worker${count === 1 ? "" : "s"}${hint}` };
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

export function openSubagentRun(
  services: AppServices,
  manager: OrchestrationManager,
  id: string,
): boolean {
  const run = manager.get(id);
  if (!run) {
    services.session.notice("warn", `Unknown subagent: ${id}`);
    return false;
  }
  return services.overlay.openPager(
    `${run.title} · ${id}`,
    formatSubagentRun(run),
    createSubagentPagerSource(manager, id),
    undefined,
    "force",
  );
}

export function handleOrchestration(services: AppServices, invocation: CommandInvocation): void {
  const manager = services.session.subagents;
  const action = invocation.args.trim().toLowerCase();
  if (action === "on" || action === "off") {
    applyOrchestration(services, manager, action === "on");
    return;
  }
  if (action === "status") {
    services.session.notice("info", `${orchestrationNotice(manager.enabled)} · worker limit ${manager.capacity} · strategy ${strategySummary(services)}`);
    return;
  }
  const limit = /^limit(?:\s+(.+))?$/.exec(action);
  if (limit) return workerLimit(services, limit[1]);
  const strategy = /^strategy(?:\s+(\S+))?$/.exec(action);
  if (strategy) {
    const value = strategy[1];
    if (value === undefined) openStrategyPicker(services);
    else if (value === "auto" || value === "peer" || value === "tiered") applyStrategy(services, value);
    else services.session.notice("warn", "usage: /orchestrator strategy [auto|peer|tiered]");
    return;
  }
  if (action === "models") {
    void openSubagentModelEditor(services);
    return;
  }
  if (action !== "") {
    services.session.notice("warn", "usage: /orchestrator [on|off|status|models|limit [1-6]|strategy [auto|peer|tiered]]");
    return;
  }
  services.overlay.openPicker(
    {
      title: `Orchestration · ${manager.enabled ? "on" : "off"}`,
      twoLine: true,
      searchDescription: true,
      options: orchestrationOptions(manager.enabled, services),
    },
    (value) => {
      services.overlay.close();
      if (value === "models") void openSubagentModelEditor(services);
      else if (value === "strategy") openStrategyPicker(services);
      else if (value === "limit" && services.session.subagents === manager) workerLimit(services);
      else applyOrchestration(services, manager, value === "on");
    },
  );
}

const SUBAGENT_USAGE = "usage: /subagents [id|steer id <direction>|stop id|restart id [direction]|apply id|discard id]";

function controlSubagent(services: AppServices, action: "stop" | "restart" | "steer", id: string | undefined, direction: string): void {
  const { session } = services;
  const manager = session.subagents;
  if (!id || (action === "stop" && direction) || (action === "steer" && !direction)) {
    session.notice("warn", SUBAGENT_USAGE);
    return;
  }
  try {
    if (action !== "stop" && !manager.enabled) throw new Error("Orchestration is off. Use /orchestrator on first.");
    const run = manager.get(id);
    if (!run) throw new Error(`Unknown subagent: ${id}`);
    if (action === "stop") manager.stop(id, run.attempt);
    else if (action === "steer") session.steerSubagent(id, direction);
    else if (direction) session.restartSubagent(id, direction);
    else session.restartSubagent(id);
    session.notice("info", `${action === "steer" ? "Direction queued" : `${action} requested`} · ${id}`);
  } catch (error) {
    session.notice("warn", error instanceof Error ? error.message : String(error));
  }
}

export function handleSubagents(services: AppServices, invocation: CommandInvocation): void {
  const manager = services.session.subagents;
  const args = invocation.args.trim().split(/\s+/, 3).filter(Boolean);
  if (args[0] === "apply" || args[0] === "discard") {
    const action = args[0];
    const id = args[1];
    if (args.length !== 2 || !id) {
      services.session.notice("warn", "usage: /subagents apply|discard id");
      return;
    }
    void services.session.integrateSubagent(id, action).then(
      (run) => services.session.notice(run.integration?.status === "applied" && !run.integration.markers?.length ? "info" : "warn",
        `${run.title} · ${subagentRunTags(run).slice(1).join(" · ") || run.integration?.status || action}`),
      (error: unknown) => services.session.notice("warn", error instanceof Error ? error.message : String(error)),
    );
    return;
  }
  if (args[0] === "stop" || args[0] === "restart" || args[0] === "steer") {
    controlSubagent(services, args[0], args[1], invocation.args.trim().replace(/^\S+\s+\S+\s*/, ""));
    return;
  }
  if (args.length > 1) {
    services.session.notice("warn", SUBAGENT_USAGE);
    return;
  }

  if (args[0] === "main") return;
  let selectedId = "main";
  const options = (): PickerOption[] => [
    { value: "main", label: "Main agent", active: selectedId === "main", icon: "◆", tone: "accent", description: "Return to the conversation; all running work continues" },
    ...manager.list().map((run) => {
      const status = SUBAGENT_STATUS_ICON[run.status] ?? { icon: "•", tone: "muted" as const };
      return {
        value: run.id,
        active: selectedId === run.id,
        icon: status.icon,
        tone: status.tone,
        label: run.title,
        description: [run.status, ...subagentRunTags(run), subagentDurationLabel(run, Date.now()), run.id, `attempt ${run.attempt}`, `${run.activeProvider ?? run.provider}/${run.activeModel ?? run.model}`].filter(Boolean).join(" · "),
      };
    }),
  ];
  const select = (id: string): void => {
    if (services.session.subagents !== manager) return;
    if (id === "main") services.overlay.close();
    else {
      selectedId = id;
      services.overlay.replacePickerOptions(options());
      openSubagentRun(services, manager, id);
    }
  };
  const opened = args[0]
    ? openSubagentRun(services, manager, args[0])
    : services.overlay.openPicker({ title: "Agents", twoLine: true, searchDescription: true, preserveSelection: true, options: options() }, select);
  if (!opened) return;

  let signature = JSON.stringify(options());
  const refresh = (): void => {
    const state = services.overlay.getState();
    if (state.kind !== "picker" || state.onSelect !== select) return;
    const next = options();
    const nextSignature = JSON.stringify(next);
    if (nextSignature === signature) return;
    signature = nextSignature;
    services.overlay.replacePickerOptions(next);
  };
  const stopWatching = watchSubagents(manager, refresh, args[0] ? undefined : () => manager.list().some(isLiveSubagentRun));
  const stopSession = services.session.subscribe(() => {
    if (services.session.subagents === manager) return;
    services.overlay.close();
    if (services.overlay.getState().kind === "picker") services.overlay.close();
    cleanup();
  });
  const stopOverlay = services.overlay.subscribe(() => {
    if (services.overlay.getState().kind === "none") cleanup();
    else refresh();
  });
  function cleanup(): void {
    stopWatching();
    stopSession();
    stopOverlay();
  }
}

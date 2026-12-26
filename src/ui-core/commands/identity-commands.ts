import type { CommandInvocation } from "../../app/commands/command.js";
import {
  identityMeta,
  nextIdentity,
  normalizeIdentity,
  type Identity,
} from "../../identity.js";
import { getDefaultIdentity, setDefaultIdentity } from "../../store/config.js";
import type { AppServices } from "../bootstrap/composition-root.js";
import type { PickerOption } from "../rendering/picker-filter.js";
import { startFreshSession } from "./session-commands.js";

const THEME_LABELS: Readonly<Record<Identity, string>> = {
  developer: "Aqua",
  hacker: "Crimson-Terracotta",
};

const IDENTITY_USAGE =
  "usage: /identity [developer|hacker|default <name>|status] · /dev · /hacker";

export function identityThemeLabel(identity: Identity): string {
  return THEME_LABELS[identity];
}

export function identityDisplayLabel(identity: Identity): string {
  return `${identityMeta(identity).label} (${identityThemeLabel(identity)})`;
}

function identityToastText(identity: Identity, persistDefault: boolean): string {
  const suffix = persistDefault ? " · saved as default" : "";
  return `Identity · ${identityDisplayLabel(identity)}${suffix}`;
}

function isBusy(services: AppServices): boolean {
  const state = services.session.getState();
  return state.running || state.compacting;
}

function warnBusy(services: AppServices): void {
  services.toast.warn(
    "Wait for the current turn/compaction to finish before switching identity.",
    { key: "identity", durationMs: 2400 },
  );
}

function announceSwitch(
  services: AppServices,
  identity: Identity,
  persistDefault: boolean,
): void {
  services.toast.success(identityToastText(identity, persistDefault), {
    key: "identity",
    durationMs: 1800,
  });
}

function startNewDeveloperSession(
  services: AppServices,
  persistDefault: boolean,
): void {
  if (services.session.canResumeFromHistory()) {
    void services.session.persistNow().catch(() => undefined);
  }
  services.session.subagents.purge();
  if (persistDefault) setDefaultIdentity("developer");
  void startFreshSession(services, "developer");
  announceSwitch(services, "developer", persistDefault);
}

function switchInPlace(
  services: AppServices,
  target: Identity,
  persistDefault: boolean,
  hadHistory: boolean,
): boolean {
  if (!services.session.setIdentity(target, { persistDefault })) return false;
  announceSwitch(services, target, persistDefault);
  if (hadHistory) {
    const prior =
      target === "developer"
        ? "prior history stays in context · "
        : "";
    services.session.notice(
      "info",
      `Switched to ${identityMeta(target).label} · ${prior}next turn uses a new system prompt prefix (one-time cache miss).`,
    );
  }
  return true;
}

function openDeveloperSwitchPicker(
  services: AppServices,
  persistDefault: boolean,
): void {
  const options: PickerOption[] = [
    {
      value: "new-session",
      label: "Start new Developer session (Recommended)",
      description: "Fresh session · prior hacker history and tool outputs stay out of context",
      active: true,
      icon: "●",
      tone: "success",
    },
    {
      value: "same-session",
      label: "Switch in this session",
      description: "Keep history · clears security reminder · one-time prompt-cache miss",
      icon: "○",
      tone: "warn",
    },
  ];
  const opened = services.overlay.openPicker(
    { title: "Switch to Developer", options },
    (value) => {
      services.overlay.close();
      if (value === "new-session") {
        startNewDeveloperSession(services, persistDefault);
        return;
      }
      switchInPlace(services, "developer", persistDefault, true);
    },
  );
  if (!opened) {
    services.toast.warn("Close the open panel before switching identity.", {
      key: "identity",
      durationMs: 2000,
    });
  }
}

export function switchIdentity(
  services: AppServices,
  target: Identity,
  options: { readonly persistDefault?: boolean } = {},
): boolean {
  if (isBusy(services)) {
    warnBusy(services);
    return false;
  }
  const persistDefault = options.persistDefault === true;
  const state = services.session.getState();
  if (target === state.identity) {
    if (persistDefault) {
      setDefaultIdentity(target);
      announceSwitch(services, target, true);
      return true;
    }
    services.toast.info(`Identity · ${identityDisplayLabel(target)} · already active`, {
      key: "identity",
      durationMs: 1400,
    });
    return false;
  }
  if (
    state.historyLength > 0 &&
    state.identity === "hacker" &&
    target === "developer"
  ) {
    openDeveloperSwitchPicker(services, persistDefault);
    return false;
  }
  return switchInPlace(services, target, persistDefault, state.historyLength > 0);
}

export function cycleIdentity(services: AppServices): void {
  switchIdentity(services, nextIdentity(services.session.getState().identity));
}

function openIdentityPicker(services: AppServices): void {
  const state = services.session.getState();
  const options: PickerOption[] = (["developer", "hacker"] as const).map((identity) => {
    const meta = identityMeta(identity);
    const active = state.identity === identity;
    return {
      value: identity,
      label: `${meta.label} · ${identityThemeLabel(identity)}`,
      description: meta.description,
      active,
      icon: active ? "●" : "○",
      tone: identity === "developer" ? "success" : "accent",
    };
  });
  const opened = services.overlay.openPicker({ title: "Identity", options }, (value) => {
    services.overlay.close();
    const target = normalizeIdentity(value);
    if (target) switchIdentity(services, target);
  });
  if (!opened) {
    services.toast.warn("Close the open panel before switching identity.", {
      key: "identity",
      durationMs: 2000,
    });
  }
}

function showIdentityStatus(services: AppServices): void {
  const state = services.session.getState();
  const saved = getDefaultIdentity();
  const cacheNote =
    state.historyLength === 0
      ? "fresh session — no cached prompt prefix yet"
      : `${state.historyLength} message${state.historyLength === 1 ? "" : "s"} in history — switching identity causes a one-time prompt-cache miss`;
  services.session.notice(
    "info",
    `identity: ${identityMeta(state.identity).label} · theme: ${identityThemeLabel(state.identity)} · default: ${identityMeta(saved).label} · cache: ${cacheNote}`,
  );
}

function warnInvalidIdentity(services: AppServices, raw: string): void {
  services.session.notice(
    "warn",
    `unknown identity: ${raw || "(empty)"} · valid: developer, hacker · ${IDENTITY_USAGE}`,
  );
}

export function handleIdentity(
  services: AppServices,
  invocation: CommandInvocation,
): void {
  const args = invocation.args.trim();
  if (!args) {
    openIdentityPicker(services);
    return;
  }
  const [first = "", second] = args.split(/\s+/);
  const head = first.toLowerCase();
  if (head === "status") {
    showIdentityStatus(services);
    return;
  }
  if (head === "help" || head === "?") {
    services.session.notice("info", IDENTITY_USAGE);
    return;
  }
  if (head === "default") {
    const target = normalizeIdentity(second);
    if (!target) {
      warnInvalidIdentity(services, second ?? "");
      return;
    }
    switchIdentity(services, target, { persistDefault: true });
    return;
  }
  const target = normalizeIdentity(head);
  if (!target) {
    warnInvalidIdentity(services, first);
    return;
  }
  switchIdentity(services, target);
}

export function handleIdentityAlias(
  services: AppServices,
  identity: Identity,
): void {
  switchIdentity(services, identity);
}

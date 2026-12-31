import { modeSwitchSummary, nextMode } from "../actions/mode-cycle.js";
import type { AppServices } from "../bootstrap/composition-root.js";
import { notify } from "../notify.js";

export function settingBelongsToMainAgent(services: AppServices, setting: string): boolean {
  if (!services.agents.viewingSubagent) return false;
  notify(services, `${setting} belongs to the main agent · Open its tab first`, {
    key: "main-agent-setting",
    durationMs: 2400,
  });
  return true;
}

export function cycleMode(services: AppServices): void {
  if (services.session.identity === "hacker" || settingBelongsToMainAgent(services, "Mode")) return;
  const mode = nextMode(services.session.getState().mode);
  services.session.setMode(mode);
  notify(services, `Mode · ${mode.toUpperCase()} — ${modeSwitchSummary(mode)} · ⇧⇥`, {
    key: "mode",
    level: "success",
    durationMs: 1800,
  });
}

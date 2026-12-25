import type { AppServices } from "../bootstrap/composition-root.js";
import { notifySuccess, notifyWarn } from "../notify.js";
import type { ToolItem, TranscriptState } from "../state/transcript-types.js";

export const BACKGROUND_SHELL_HINT = "ctrl+B to background";

export function foregroundShellId(item: ToolItem): string | undefined {
  if (item.name !== "shell.exec" || item.status !== "running" || item.pending) return;
  return item.foregroundJobId;
}

function currentShell(state: TranscriptState): string | undefined {
  if (!state.foregroundShellItemId) return;
  const item = state.byId.get(state.foregroundShellItemId);
  return item?.kind === "tool" ? foregroundShellId(item) : undefined;
}

export function backgroundShell(services: AppServices, chord: string, repeat = false): boolean {
  if (chord !== "ctrl+b" || services.focus.inputCaptured || services.focus.hasOverlay()) return false;
  const id = currentShell(services.transcript.getState());
  if (!id) return false;
  if (repeat) return true;
  const receipt = services.ports.jobs.backgroundShell?.(services.session.sessionId, id);
  if (receipt?.ok) notifySuccess(services, `Moved to Responder · job ${id}`, { key: "shell-handoff" });
  else notifyWarn(services, receipt?.output ?? "Command is no longer running", { key: "shell-handoff" });
  return true;
}

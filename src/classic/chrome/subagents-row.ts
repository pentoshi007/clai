import type { SubagentsRuntimeState } from "../../app/controllers/session-controller.js";
import { clipToWidth } from "../render/ansi-text.js";
import type { InkTheme } from "../render/ink-theme.js";

export interface SubagentsViewInput {
  readonly ink: InkTheme;
  readonly columns: number;
  readonly state: SubagentsRuntimeState;
}

export function subagentsVisible(state: SubagentsRuntimeState): boolean {
  return state.running > 0 || state.pendingDelivery > 0 || state.awaitingIntegration > 0;
}

export function subagentsRow(input: SubagentsViewInput): string {
  const { ink, state } = input;
  const running = state.running > 0;
  const token = running ? "cyan" : state.settled > 0 ? "success" : "muted";
  const bullet = ink.fg(token, ink.glyphs.assistantBullet);
  const parts = [
    `${state.running} running`,
    ...(state.implementing > 0 ? [`${state.implementing} implementing`] : []),
    `${state.settled} done`,
  ];
  const summary = ink.fg(token, parts.join(` ${ink.glyphs.separator} `));
  const held = state.awaitingIntegration > 0
    ? ` ${ink.fg("activity", `${ink.glyphs.separator} ${state.awaitingIntegration} awaiting integration`)}`
    : "";
  const inspect = ink.fg("muted", `${ink.glyphs.separator} /subagents`);

  return clipToWidth(
    `${bullet} ${summary}${held} ${inspect}`,
    Math.max(1, Math.floor(input.columns)),
    ink.glyphs.ellipsis,
  );
}

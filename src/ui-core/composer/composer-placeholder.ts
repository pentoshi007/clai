import type { FollowUpMode } from "../../app/follow-up-mode.js";
import { renderColumns } from "../rendering/text-width.js";

export type ComposerPhase = "idle" | "running" | "suspended";

export interface ComposerPlaceholderInput {
  readonly phase: ComposerPhase;
  readonly followUpMode?: FollowUpMode | undefined;
  /** Columns available to the placeholder; trailing hints drop to fit. */
  readonly width: number;
  /** How this frontend inserts a newline, e.g. `Shift+Enter newline`. */
  readonly newlineLabel: string;
  readonly identitySwitchHint?: string | undefined;
  readonly subagent?: boolean | undefined;
  readonly unicode?: boolean | undefined;
}

/**
 * The dim hint shown in an empty composer. Both frontends call this so the
 * idle composer teaches the same things: mentions, newline, mode switch.
 * Hints are dropped from the end, whole, rather than cut mid-word.
 */
export function composerPlaceholder(input: ComposerPlaceholderInput): string {
  const unicode = input.unicode ?? true;
  if (input.phase === "suspended") return "input locked";
  if (input.phase === "running") return `type to ${input.followUpMode ?? "steer"} a message${unicode ? "…" : "..."}`;

  const separator = unicode ? " · " : " - ";
  const hints = [
    input.subagent ? "message this agent" : "ask anything",
    ...(input.identitySwitchHint ? [input.identitySwitchHint] : []),
    "@ file or folder",
    input.newlineLabel,
    ...(input.subagent ? [] : [unicode ? "⇧⇥ mode" : "shift+tab mode"]),
  ];
  const width = Math.max(0, Math.floor(input.width));
  let shown = hints[0]!;
  for (const hint of hints.slice(1)) {
    const next = `${shown}${separator}${hint}`;
    if (renderColumns(next) > width) break;
    shown = next;
  }
  return shown;
}

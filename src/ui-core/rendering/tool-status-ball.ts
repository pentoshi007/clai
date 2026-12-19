import { Chalk } from "chalk";
import type { ColorMode } from "../../app/ports/terminal-port.js";
import type { ToolStatus, TranscriptState } from "../state/transcript-types.js";
import { nearestAnsi256 } from "./ansi-palette.js";
import type { Theme } from "./theme.js";

export const TOOL_BALL_WIDTH = 1;
export const TOOL_BALL_INTERVAL_MS = 600;

type RGB = readonly [number, number, number];
const CYCLE: readonly RGB[] = [[240, 82, 78], [95, 215, 95], [250, 204, 21]];
const PAINT = {
  none: new Chalk({ level: 0 }),
  "16": new Chalk({ level: 1 }),
  "256": new Chalk({ level: 2 }),
  truecolor: new Chalk({ level: 3 }),
};

export function toolBallColorIndex(now: number): number {
  return Math.floor(Math.max(0, now) / TOOL_BALL_INTERVAL_MS) % CYCLE.length;
}

export function toolStatusBall(status: ToolStatus, now: number, theme: Theme, colorMode: ColorMode, unicode = true): string {
  const paint = PAINT[colorMode];
  const glyph = ballGlyph(status, unicode);
  if (status === "running") return paint.rgb(...CYCLE[toolBallColorIndex(now)]!)(glyph);
  if (status === "queued") {
    if (colorMode === "16") return paint.gray(glyph);
    if (colorMode === "256") return paint.ansi256(nearestAnsi256(theme.muted))(glyph);
    return paint.hex(theme.muted)(glyph);
  }
  return paint.hex(status === "ok" ? theme.success : theme.diffDel)(glyph);
}

function ballGlyph(status: ToolStatus, unicode: boolean): string {
  if (unicode) return "●";
  return status === "failed" || status === "blocked" ? "x" : "*";
}

const idleTranscripts = new WeakSet<TranscriptState["byId"]>();

export function hasAnimatedTools(state: TranscriptState): boolean {
  if (idleTranscripts.has(state.byId)) return false;
  for (let index = state.order.length - 1; index >= 0; index--) {
    const item = state.byId.get(state.order[index]!);
    if (item?.kind === "turn-summary") break;
    if (item?.kind === "tool" && item.status === "running" && !item.pending) return true;
  }
  idleTranscripts.add(state.byId);
  return false;
}

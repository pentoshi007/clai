/** @jsxImportSource @opentui/react */

import { useSyncExternalStore, type ReactNode } from "react";
import type { ToolStatus } from "../../../ui-core/state/transcript-types.js";
import type { Theme } from "../../../ui-core/rendering/theme.js";
import type { ColorMode } from "../../../app/ports/terminal-port.js";
import { TOOL_BALL_INTERVAL_MS, TOOL_BALL_WIDTH, toolStatusBall } from "../../../ui-core/rendering/tool-status-ball.js";
import { ansiToStyledText } from "../../rendering/ansi-to-styled.js";

const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;
let frameTime = 0;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (timer === undefined) {
    frameTime = Date.now();
    timer = setInterval(() => {
      frameTime = Date.now();
      for (const notify of listeners) notify();
    }, TOOL_BALL_INTERVAL_MS);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    clearInterval(timer);
    timer = undefined;
  };
}

const currentFrame = () => frameTime;
const staticFrame = () => 0;
const idle = () => () => {};

export function ToolStatusBall(props: {
  status: ToolStatus;
  theme: Theme;
  colorMode: ColorMode;
  unicode: boolean;
  reducedMotion: boolean;
}): ReactNode {
  const { status, theme, colorMode, unicode, reducedMotion } = props;
  const active = status === "running" && !reducedMotion && colorMode !== "none";
  const now = useSyncExternalStore(active ? subscribe : idle, active ? currentFrame : staticFrame);
  const content = ansiToStyledText(toolStatusBall(status, now, theme, colorMode, unicode));
  return <text content={content} selectable={false} wrapMode="none" style={{ width: TOOL_BALL_WIDTH, height: 1, flexShrink: 0 }} />;
}

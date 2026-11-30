import { createElement, useSyncExternalStore, type ReactNode } from "react";
import { TextAttributes } from "@opentui/core";
import type { Theme } from "../../../ui-core/rendering/theme.js";
import { jumpToLatestLabel } from "../../../ui-core/rendering/jump-to-latest.js";
import { renderColumns } from "../../../ui-core/rendering/text-width.js";
import { transcriptScrollPort } from "../transcript/transcript-scroll-port.js";
import { useClickWithoutDrag } from "../transcript/use-click-without-drag.js";

export function JumpToLatest(props: {
  readonly label: string;
  readonly theme: Theme;
  readonly onJump: () => void;
}): ReactNode {
  const { label, theme, onJump } = props;
  const click = useClickWithoutDrag(onJump);
  return createElement("text", {
    id: "jump-to-latest",
    selectable: false,
    wrapMode: "none",
    onMouseDown: click.onMouseDown,
    onMouseUp: click.onMouseUp,
    style: { height: 1, flexShrink: 0, fg: theme.white, bg: theme.chip, attributes: TextAttributes.BOLD },
  }, label);
}

/** Floats over the bottom row of the transcript, centered, while older content is in view. */
export function JumpToLatestOverlay(props: {
  readonly theme: Theme;
  readonly width: number;
  readonly enabled: boolean;
  readonly onJump: () => void;
}): ReactNode {
  const away = useSyncExternalStore(
    transcriptScrollPort.onMetrics,
    () => transcriptScrollPort.metrics.linesBelow > 0 || Boolean(transcriptScrollPort.metrics.hasNewerContent),
    () => false,
  );
  if (!away || !props.enabled) return null;
  const label = jumpToLatestLabel(props.width >= 40 ? 20 : 10, true);
  if (label === "") return null;
  const labelWidth = renderColumns(label);
  return createElement("box", {
    id: "jump-to-latest-slot",
    style: { position: "absolute", left: Math.max(0, Math.floor((props.width - labelWidth) / 2)), bottom: 0, width: labelWidth, height: 1, zIndex: 10 },
  }, createElement(JumpToLatest, { label, theme: props.theme, onJump: props.onJump }));
}

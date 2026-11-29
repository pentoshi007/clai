/** @jsxImportSource @opentui/react */

import { useEffect, useRef, useState, type ReactNode } from "react";
import { TextAttributes, type MouseEvent } from "@opentui/core";
import type { Theme } from "../../../ui-core/rendering/theme.js";
import { renderColumns } from "../../../ui-core/rendering/text-width.js";

const BADGE = " YOU ";

/** One line of prompt text: whitespace and newlines collapse, then it is clipped to `width` columns. */
export function stickyPromptLine(text: string, width: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (width <= 0) return "";
  if (renderColumns(flat) <= width) return flat;
  let out = "";
  for (const char of flat) {
    if (renderColumns(out + char) > width - 1) break;
    out += char;
  }
  return `${out.trimEnd()}…`;
}

/**
 * Pins the prompt of the turn being read to the top of the transcript while
 * that prompt is scrolled out of view. Clicking it scrolls back to the prompt.
 */
export function StickyPrompt(props: {
  readonly text: string;
  readonly theme: Theme;
  readonly width: number;
  readonly onJump: () => void;
  /** Dimmed for the short moment before it hides after scrolling stops. */
  readonly fading?: boolean | undefined;
  readonly onHover?: ((over: boolean) => void) | undefined;
}): ReactNode {
  const { text, theme, width, onJump, fading = false, onHover } = props;
  const [hovered, setHovered] = useState(false);
  const hover = (over: boolean): void => {
    setHovered(over);
    onHover?.(over);
  };
  const release = useRef(onHover);
  release.current = onHover;
  useEffect(() => () => release.current?.(false), []);
  const dim = fading && !hovered;
  const budget = Math.max(1, width - renderColumns(BADGE) - 3);
  const swallow = (event: MouseEvent): void => {
    event.preventDefault();
    event.stopPropagation();
  };
  return (
    <box
      id="sticky-prompt"
      onMouseDown={(event: MouseEvent) => {
        swallow(event);
        if (event.button === 0) onJump();
      }}
      onMouseUp={swallow}
      onMouseOver={() => hover(true)}
      onMouseOut={() => hover(false)}
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        width: "100%",
        height: 1,
        zIndex: 20,
        flexDirection: "row",
        paddingLeft: 1,
        paddingRight: 1,
        backgroundColor: hovered ? theme.chip : theme.statusBackground,
      }}
    >
      <text
        selectable={false}
        content={BADGE}
        style={{ fg: dim ? theme.muted : theme.foreground, bg: theme.chip, attributes: dim ? TextAttributes.DIM : TextAttributes.BOLD }}
      />
      <text selectable={false} content=" " />
      <text
        selectable={false}
        wrapMode="none"
        content={stickyPromptLine(text, budget)}
        style={{ fg: hovered ? theme.white : dim ? theme.muted : theme.foreground, attributes: dim ? TextAttributes.DIM : TextAttributes.NONE, flexShrink: 1 }}
      />
    </box>
  );
}

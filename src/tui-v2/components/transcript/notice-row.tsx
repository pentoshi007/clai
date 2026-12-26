/** @jsxImportSource @opentui/react */

import { useMemo, type ReactNode } from "react";
import { TextAttributes } from "@opentui/core";
import { useTerminalDimensionsContext } from "../../hooks/terminal-dimensions.js";
import type { NoticeItem } from "../../../ui-core/state/transcript-types.js";
import type { Theme } from "../../../ui-core/rendering/theme.js";
import { wrapAnsiLine } from "../../../ui-core/rendering/markdown.js";
import { viewFullLabel } from "../../../ui-core/rendering/view-full.js";
import { LinkableText } from "./linkable-text.js";
import { useClickWithoutDrag } from "./use-click-without-drag.js";

const BADGE_WIDTH = 6;
const BODY_PADDING = 1;

function badge(item: NoticeItem, theme: Theme): { label: string; fg: string; bg: string } {
  if (item.tone === "goal") return { label: " GOAL ", fg: "#FFFFFF", bg: item.level === "info" ? theme.chipIndigo : item.level === "warn" ? "#D97706" : "#B91C1C" };
  if (item.level === "warn") return { label: " WARN ", fg: "#FFFFFF", bg: "#D97706" };
  if (item.level === "error") return { label: " ERR  ", fg: "#FFFFFF", bg: "#B91C1C" };
  return { label: " INFO ", fg: "#FFFFFF", bg: "#3F3F46" };
}

function bodyColor(item: NoticeItem, theme: Theme): string {
  if (item.level === "warn") return theme.activity;
  if (item.level === "error") return theme.diffDel;
  return item.tone === "goal" ? theme.magenta : theme.cyan;
}

export function NoticeRow(props: {
  item: NoticeItem;
  theme: Theme;
  contentWidth?: number | undefined;
  onViewFull?: ((text: string) => void) | undefined;
}): ReactNode {
  const { item, theme, contentWidth, onViewFull } = props;
  const { width: termWidth } = useTerminalDimensionsContext();
  const click = useClickWithoutDrag(() => {
    if (item.fullText !== undefined) onViewFull?.(item.fullText);
  });
  const b = badge(item, theme);
  const fg = bodyColor(item, theme);

  const wrapWidth = Math.max(
    20,
    (contentWidth != null ? contentWidth : Math.max(40, termWidth - 8)) -
      BADGE_WIDTH -
      BODY_PADDING,
  );
  const lines = useMemo(
    () => item.text.split("\n").flatMap((line) => wrapAnsiLine(line, wrapWidth)),
    [item.text, wrapWidth],
  );
  const viewFull = item.fullText !== undefined && onViewFull ? viewFullLabel(wrapWidth) : "";

  return (
    <box
      id={item.id}
      style={{
        marginBottom: 1,
        flexDirection: "row",
        width: "100%",
        alignItems: "flex-start",
      }}
    >
      <text
        selectable
        style={{
          fg: b.fg,
          bg: b.bg,
          attributes: TextAttributes.BOLD,
          flexShrink: 0,
        }}
      >
        {b.label}
      </text>
      <box
        style={{
          flexGrow: 1,
          flexShrink: 1,
          flexDirection: "column",
          paddingLeft: BODY_PADDING,
          minWidth: 0,
        }}
      >
        {lines.map((content, i) => (
          <LinkableText
            key={i}
            text={content}
            theme={theme}
            fg={fg}
            selectable
            wrapMode="none"
          />
        ))}
        {viewFull ? (
          <text
            id={`${item.id}-view-full`}
            selectable={false}
            content={viewFull}
            onMouseDown={click.onMouseDown}
            onMouseUp={click.onMouseUp}
            style={{ height: 1, width: viewFull.length, flexShrink: 0, fg: theme.accent }}
          />
        ) : null}
      </box>
    </box>
  );
}

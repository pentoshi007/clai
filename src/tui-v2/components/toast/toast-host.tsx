/** @jsxImportSource @opentui/react */

import { memo, useEffect, useState, type ReactNode } from "react";
import { countRender } from "../../perf/render-counters.js";
import { TextAttributes } from "@opentui/core";
import type {
  ToastController,
  ToastItem,
  ToastLevel,
} from "../../../ui-core/controllers/toast-controller.js";
import { TOAST_ENTER_MS } from "../../../ui-core/controllers/toast-controller.js";
import type { Theme } from "../../../ui-core/rendering/theme.js";
import { useToastState } from "../../../ui-core/react/use-toast.js";
import { centerChromeRow, fitOneLine } from "../../../ui-core/rendering/pager-chrome.js";
import { renderColumns } from "../../../ui-core/rendering/text-width.js";
import { overlaySize } from "../../../ui-core/layout/overlay-size.js";
import {
  TOAST_BOX_HEIGHT,
  nextToastFrameDelay,
  toastAnimAt,
} from "./toast-anim.js";

export interface ToastHostProps {
  readonly toast: ToastController;
  readonly theme: Theme;
  readonly termWidth: number;
  readonly termHeight: number;
  readonly compact?: boolean;
}

const TOAST_STACK_GAP = 1;

const TICK_MS = 33;

const H_PAD = 2;

const MAX_BODY_LINES = 6;

function levelGlyph(level: ToastLevel): string {
  switch (level) {
    case "success":
      return "✓";
    case "warn":
      return "!";
    case "error":
      return "✗";
    default:
      return "·";
  }
}

function levelPlate(level: ToastLevel, theme: Theme): string {
  switch (level) {
    case "success":
      return theme.successBg;
    case "error":
      return theme.failedBg;
    default:
      return theme.mode;
  }
}

export function wrapToastBody(
  level: ToastLevel,
  message: string,
  innerWidth: number,
): string[] {
  const w = Math.max(8, innerWidth);
  const prefix = `${levelGlyph(level)}  `;
  const indent = " ".repeat(Math.min(prefix.length, w));
  const words = message.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  if (words.length === 0) return [prefix.trimEnd() || "·"];

  const lines: string[] = [];
  let line = prefix;
  let isFirst = true;

  const push = (s: string): void => {
    lines.push(s);
  };

  for (const word of words) {
    const lead = isFirst ? prefix : indent;
    if (lines.length === 0 && isFirst) {
      if (prefix.length + word.length <= w) {
        line = prefix + word;
        isFirst = false;
        continue;
      }
      const chunk = word.slice(0, Math.max(1, w - prefix.length));
      push(prefix + chunk);
      let rest = word.slice(chunk.length);
      while (rest.length > 0 && lines.length < MAX_BODY_LINES) {
        const piece = rest.slice(0, w - indent.length);
        push(indent + piece);
        rest = rest.slice(piece.length);
      }
      isFirst = false;
      line = indent;
      continue;
    }

    const candidate = `${line} ${word}`;
    if (candidate.length <= w) {
      line = candidate;
      continue;
    }
    push(line);
    if (lines.length >= MAX_BODY_LINES) break;
    if (indent.length + word.length <= w) {
      line = indent + word;
    } else {
      let rest = word;
      while (rest.length > 0 && lines.length < MAX_BODY_LINES) {
        const piece = rest.slice(0, Math.max(1, w - indent.length));
        if (line !== indent && line.length > indent.length) {
          push(line);
          if (lines.length >= MAX_BODY_LINES) break;
        }
        line = indent + piece;
        rest = rest.slice(piece.length);
        if (rest.length === 0) break;
        push(line);
        line = indent;
      }
    }
  }
  if (line.trim().length > 0 && lines.length < MAX_BODY_LINES) {
    if (lines[lines.length - 1] !== line) push(line);
  }

  if (lines.length >= MAX_BODY_LINES) {
    const last = lines[MAX_BODY_LINES - 1] ?? "";
    lines.length = MAX_BODY_LINES;
    if (!last.endsWith("…")) {
      lines[MAX_BODY_LINES - 1] =
        last.length >= w
          ? `${last.slice(0, Math.max(1, w - 1))}…`
          : `${last}…`;
    }
  }

  return lines.map((l) => (l.length > w ? l.slice(0, w) : l));
}

export function padToastLines(bodyLines: string[], chipWidth: number): string[] {
  const inner = Math.max(1, chipWidth - H_PAD * 2);
  return bodyLines.map((line) => centerChromeRow(fitOneLine([line.trim()], inner), chipWidth));
}

export const TOAST_MIN_CHIP_WIDTH = 16;

export function toastChipWidth(
  level: ToastLevel,
  message: string,
  maxWidth: number,
): number {
  const wrapped = wrapToastBody(level, message, Math.max(8, maxWidth - H_PAD * 2));
  const contentWidth = Math.max(...wrapped.map((line) => renderColumns(line)), 1);
  return Math.min(maxWidth, Math.max(TOAST_MIN_CHIP_WIDTH, contentWidth + H_PAD * 2));
}

function ToastPill(props: {
  item: ToastItem;
  theme: Theme;
  top: number;
  left: number;
  width: number;
  bodyLines: string[];
  visibility: number;
}): ReactNode {
  const { item, theme, top, left, width, bodyLines, visibility } = props;
  if (visibility <= 0.02) return null;

  const plate = levelPlate(item.level, theme);
  const textFg = theme.white;
  const dim = visibility < 0.85;
  const attrs = dim
    ? TextAttributes.BOLD | TextAttributes.DIM
    : TextAttributes.BOLD;
  const height = bodyLines.length;

  return (
    <box
      style={{
        position: "absolute",
        top,
        left,
        width,
        height,
        zIndex: 1000,
        backgroundColor: plate,
        flexDirection: "column",
        justifyContent: "center",
        alignItems: "stretch",
        paddingLeft: 0,
        paddingRight: 0,
        paddingTop: 0,
        paddingBottom: 0,
      }}
    >
      {bodyLines.map((line, i) => (
        <text
          key={`${item.id}-L${i}`}
          selectable={false}
          content={line}
          style={{
            fg: textFg,
            bg: plate,
            height: 1,
            width,
            attributes: attrs,
          }}
        />
      ))}
    </box>
  );
}

function ToastHostImpl(props: ToastHostProps): ReactNode {
  countRender("ToastHost");
  const { toast, theme, termWidth, termHeight, compact } = props;
  const items = useToastState(toast);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (items.length === 0 || compact) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = (at: number): void => {
      const delay = nextToastFrameDelay(items, at, TICK_MS);
      timer = delay === undefined ? undefined : setTimeout(tick, delay);
      (timer as unknown as { unref?: () => void } | undefined)?.unref?.();
    };
    const tick = (): void => {
      const at = Date.now();
      setNow(at);
      schedule(at);
    };
    schedule(Date.now());
    return () => clearTimeout(timer);
  }, [items, compact]);

  if (items.length === 0) return null;

  if (compact) {
    const size = overlaySize(termWidth, termHeight);
    if (!size.marginTop) return null;
    const item = items.at(-1)!;
    return (
      <text
        selectable={false}
        content={centerChromeRow(`${levelGlyph(item.level)} ${item.message.replace(/\s+/g, " ")}`, size.width)}
        style={{
          position: "absolute", top: 0, left: size.marginX, width: size.width, height: 1,
          zIndex: 1000, fg: theme.white, bg: levelPlate(item.level, theme),
        }}
      />
    );
  }

  const maxWidth = Math.min(Math.max(1, termWidth), Math.max(20, Math.min(termWidth - 4, Math.floor(termWidth * 0.85))));
  const ordered = [...items].reverse();

  const maxStack = Math.max(
    1,
    Math.min(3, Math.floor((termHeight - 4) / (TOAST_BOX_HEIGHT + TOAST_STACK_GAP))),
  );
  const visible = ordered.slice(0, maxStack);

  let stackY = 0;
  return (
    <>
      {visible.map((item) => {
        const toastWidth = toastChipWidth(item.level, item.message, maxWidth);
        const bodyLines = padToastLines(
          wrapToastBody(item.level, item.message, Math.max(8, toastWidth - H_PAD * 2)),
          toastWidth,
        );
        const boxHeight = bodyLines.length;
        const left = Math.max(0, Math.floor((termWidth - toastWidth) / 2));
        const anim = toastAnimAt(
          item.sticky
            ? Math.min(now - item.createdAt, TOAST_ENTER_MS)
            : now - item.createdAt,
          item.durationMs,
          boxHeight,
        );
        if (anim.phase === "gone") return null;
        const top = anim.top + stackY;
        stackY += boxHeight + TOAST_STACK_GAP;
        if (top + boxHeight < 0) return null;
        return (
          <ToastPill
            key={item.id}
            item={item}
            theme={theme}
            top={top}
            left={left}
            width={toastWidth}
            bodyLines={bodyLines}
            visibility={anim.visibility}
          />
        );
      })}
    </>
  );
}
export const ToastHost = memo(ToastHostImpl);
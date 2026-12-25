/** @jsxImportSource @opentui/react */

import { memo, useEffect, useState, type ReactNode } from "react";
import { countRender } from "../../perf/render-counters.js";
import { TextAttributes, type MouseEvent } from "@opentui/core";
import type {
  ToastController,
  ToastItem,
  ToastLevel,
} from "../../../ui-core/controllers/toast-controller.js";
import { TOAST_ENTER_MS, toastTruncated } from "../../../ui-core/controllers/toast-controller.js";
import type { Theme } from "../../../ui-core/rendering/theme.js";
import { useToastState } from "../../../ui-core/react/use-toast.js";
import { centerChromeRow, fitOneLine, wrapPagerLine } from "../../../ui-core/rendering/pager-chrome.js";
import { renderColumns } from "../../../ui-core/rendering/text-width.js";
import { viewFullLabel } from "../../../ui-core/rendering/view-full.js";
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
  readonly onViewFull?: ((id: string) => void) | undefined;
}

const TOAST_STACK_GAP = 1;

const TICK_MS = 33;

const H_PAD = 2;

const MIN_CLIPPED_TEXT = 8;

const MAX_BODY_LINES = 6;

const SHORT_BODY_LINES = 3;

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

export interface ToastBody {
  readonly lines: readonly string[];
  readonly clipped: boolean;
}

export function layoutToastBody(level: ToastLevel, message: string, innerWidth: number, maxLines = MAX_BODY_LINES): ToastBody {
  const width = Math.max(8, innerWidth);
  const prefix = `${levelGlyph(level)}  `;
  const wrapped = wrapPagerLine(message.replace(/\s+/g, " ").trim(), width - prefix.length).map((line) => line.trim());
  const clipped = wrapped.length > maxLines;
  const shown = wrapped.slice(0, maxLines);
  if (clipped) shown.push(fitOneLine([`${shown.pop() ?? ""}…`], width - prefix.length));
  const indent = " ".repeat(prefix.length);
  return { lines: shown.map((line, index) => `${index === 0 ? prefix : indent}${line}`), clipped };
}

export function wrapToastBody(level: ToastLevel, message: string, innerWidth: number): string[] {
  return [...layoutToastBody(level, message, innerWidth).lines];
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

function pressable(open: (() => void) | undefined) {
  if (!open) return {};
  return {
    onMouseDown(event: MouseEvent): void {
      event.preventDefault();
      event.stopPropagation();
      open();
    },
  };
}

function ToastPill(props: {
  item: ToastItem;
  theme: Theme;
  top: number;
  left: number;
  width: number;
  bodyLines: string[];
  visibility: number;
  onViewFull?: (() => void) | undefined;
}): ReactNode {
  const { item, theme, top, left, width, bodyLines, visibility, onViewFull } = props;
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
      id={`toast-${item.id}`}
      {...pressable(onViewFull)}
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
  const { toast, theme, termWidth, termHeight, compact, onViewFull } = props;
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
    const message = `${levelGlyph(item.level)} ${item.message.replace(/\s+/g, " ")}`;
    const clipped = toastTruncated(item) || renderColumns(message) > size.width;
    const label = clipped && onViewFull ? viewFullLabel(size.width - MIN_CLIPPED_TEXT) : "";
    const content = label ? `${fitOneLine([message], size.width - renderColumns(label) - 1)} ${label}` : message;
    return (
      <text
        id="toast-compact"
        selectable={false}
        {...pressable(label ? () => onViewFull?.(item.id) : undefined)}
        content={centerChromeRow(content, size.width)}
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
        const innerWidth = Math.max(8, toastWidth - H_PAD * 2);
        const body = layoutToastBody(item.level, item.message, innerWidth, onViewFull ? SHORT_BODY_LINES : MAX_BODY_LINES);
        const label = onViewFull && (body.clipped || toastTruncated(item)) ? viewFullLabel(innerWidth, { chord: true }) : "";
        const bodyLines = padToastLines(label ? [...body.lines, label] : [...body.lines], toastWidth);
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
            onViewFull={label ? () => onViewFull?.(item.id) : undefined}
            visibility={anim.visibility}
          />
        );
      })}
    </>
  );
}
export const ToastHost = memo(ToastHostImpl);
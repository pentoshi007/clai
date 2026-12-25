/** @jsxImportSource @opentui/react */

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useKeyboard } from "@opentui/react";
import { TextAttributes, type ScrollBoxRenderable } from "@opentui/core";
import { useTerminalDimensionsContext } from "../../hooks/terminal-dimensions.js";
import type { AppServices } from "../../../ui-core/bootstrap/composition-root.js";
import type { Theme } from "../../../ui-core/rendering/theme.js";
import { chordFromKeyEvent } from "../../input/chord-from-opentui-key.js";
import { activeIndex, filterPickerOptions, optionIndex, pickerOptionText } from "../../../ui-core/rendering/picker-filter.js";
import { pickerToneColor } from "../../../ui-core/rendering/picker-style.js";
import { hasUltraEffect, splitCurrentMarker, ultraGlow } from "../../../ui-core/rendering/picker-accents.js";
import { layoutPickerOptions, pickerCursorStep, pickerScrollTop, pickerSelectionAfterScroll, pickerWindow } from "../../../ui-core/rendering/picker-layout.js";
import { centerChromeRow, fitOneLine } from "../../../ui-core/rendering/pager-chrome.js";
import { overlaySize } from "../../../ui-core/layout/overlay-size.js";
import type { PickerPosition, PickerRequest } from "../../../ui-core/controllers/overlay-controller.js";
import { VIEW_FULL_CHORD, VIEW_FULL_HINT } from "../../../ui-core/rendering/view-full.js";
import { deletionUnit, draftAfterDeletion } from "../../../ui-core/input/draft-deletion.js";
import { bgColor, optionRowBackground } from "../../rendering/terminal-color.js";

export interface PickerProps {
  readonly services: AppServices;
  readonly theme: Theme;
  readonly request: PickerRequest;
  readonly position?: PickerPosition | undefined;
}

const HIDDEN_SCROLLBARS = { visible: false, showArrows: false } as const;

function isPrintableFilterChar(key: {
  readonly name: string;
  readonly sequence: string;
  readonly ctrl?: boolean;
  readonly meta?: boolean;
  readonly option?: boolean;
  readonly super?: boolean;
}): boolean {
  if (key.ctrl || key.meta || key.option || key.super) return false;
  return key.sequence.length === 1 && key.sequence >= " " && key.sequence !== "\x7f";
}

export function Picker(props: PickerProps): ReactNode {
  const { services, theme, request, position } = props;
  const { width: termWidth, height: termHeight } = useTerminalDimensionsContext();
  const size = overlaySize(termWidth, termHeight);
  const border = size.width >= 5 && size.height >= 3;
  const innerW = Math.max(1, size.width - (border ? 2 : 0));
  const innerH = Math.max(1, size.height - (border ? 2 : 0));
  const showTitle = innerH >= 4;
  const showFilter = innerH >= 3;
  const bodyHeight = innerH - Number(showTitle) - Number(showFilter) - Number(innerH >= 2);
  const [query, setQuery] = useState(position?.query ?? "");
  const [viewportHeight, setViewportHeight] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const scrollRef = useRef<ScrollBoxRenderable>(null);
  const isHistory = Boolean(request.historyStyle);
  const twoLineLayout = Boolean(request.twoLine) || isHistory;
  const filtered = useMemo(() => filterPickerOptions(request.options, query, {
    searchDescription: request.searchDescription ?? isHistory,
  }), [request.options, query, request.searchDescription, isHistory]);
  const [cursor, setCursor] = useState(() => position ? optionIndex(filtered, position.value) : activeIndex(filtered));
  const cursorRef = useRef(cursor);
  const items = useMemo(
    () => layoutPickerOptions(filtered, innerW, twoLineLayout, 0, request.descriptionLines),
    [filtered, innerW, twoLineLayout, request.descriptionLines],
  );
  const selected = Math.min(cursor, Math.max(0, filtered.length - 1));
  const window = pickerWindow(items, scrollTop, bodyHeight);
  const previousFilter = useRef({ options: filtered, query });

  function selectIndex(index: number): void {
    cursorRef.current = index;
    setCursor(index);
  }

  useEffect(() => {
    const previous = previousFilter.current;
    if (previous.options === filtered && previous.query === query) return;
    if (request.preserveSelection && previous.query === query) {
      const index = cursorRef.current;
      const value = previous.options[index]?.value;
      const next = filtered.findIndex((option) => option.value === value);
      selectIndex(next >= 0 ? next : Math.min(index, Math.max(0, filtered.length - 1)));
    } else {
      selectIndex(query.trim() ? 0 : activeIndex(filtered));
    }
    previousFilter.current = { options: filtered, query };
  }, [filtered, query, request.preserveSelection]);
  useEffect(() => {
    const sb = scrollRef.current;
    if (!sb) return;
    const syncViewport = (): void => {
      setScrollTop(Math.max(0, sb.scrollTop));
      setViewportHeight(sb.viewport.height);
    };
    sb.verticalScrollBar.on("change", syncViewport);
    sb.viewport.on("resize", syncViewport);
    syncViewport();
    return () => {
      sb.verticalScrollBar.off("change", syncViewport);
      sb.viewport.off("resize", syncViewport);
    };
  }, []);
  useEffect(() => {
    const sb = scrollRef.current;
    if (!sb || viewportHeight <= 0) return;
    sb.scrollTo(pickerScrollTop(items, selected, viewportHeight, sb.scrollTop));
  }, [selected, items, viewportHeight]);

  function viewFull(value: string): void {
    services.overlay.viewPickerText({ query, value });
  }

  useKeyboard((key) => {
    if (key.defaultPrevented || key.eventType === "release") return;
    const chord = chordFromKeyEvent(key);
    const index = Math.min(cursorRef.current, Math.max(0, filtered.length - 1));
    if (["up", "down", "tab", "shift+tab"].includes(chord)) {
      key.preventDefault();
      const backwards = chord === "up" || chord === "shift+tab";
      const next = pickerCursorStep(request, index, backwards ? -1 : 1, filtered.length);
      selectIndex(next);
      const sb = scrollRef.current;
      const item = items[next];
      if (sb && item && item.height > sb.viewport.height) sb.scrollTo(item.top);
      return;
    }
    if (request.adjustment && (chord === "left" || chord === "right")) {
      key.preventDefault();
      const option = filtered[index];
      if (option) services.overlay.adjustPicker(option.value, chord === "left" ? -1 : 1);
      return;
    }
    if (["pageup", "pagedown", "left", "right"].includes(chord)) {
      key.preventDefault();
      const sb = scrollRef.current;
      const direction = chord === "pageup" || chord === "left" ? -1 : 1;
      const distance = chord === "left" || chord === "right" ? 1 : Math.max(1, sb?.viewport.height ?? 1);
      const delta = direction * distance;
      sb?.scrollBy(delta);
      if (sb) {
        const next = pickerSelectionAfterScroll(items, index, sb.scrollTop, sb.viewport.height);
        if (next !== index) selectIndex(next);
      }
      return;
    }
    if (chord === "home" || chord === "end") {
      key.preventDefault();
      const next = chord === "home" ? 0 : Math.max(0, filtered.length - 1);
      selectIndex(next);
      scrollRef.current?.scrollTo(items[next]?.top ?? 0);
      return;
    }
    if (chord === "enter") {
      key.preventDefault();
      const option = filtered[index];
      if (option) services.overlay.selectPicker(option.value);
      return;
    }
    if (chord === "escape") {
      key.preventDefault();
      services.overlay.close();
      return;
    }
    if (chord === VIEW_FULL_CHORD) {
      key.preventDefault();
      const option = filtered[index];
      if (option) viewFull(option.value);
      return;
    }
    const deletion = key.name === "delete" ? "backspace" : chord;
    if (deletionUnit(deletion)) {
      key.preventDefault();
      setQuery((value) => draftAfterDeletion(value, deletion) ?? value);
      return;
    }
    if (request.rowAction && chord === request.rowAction.chord) {
      key.preventDefault();
      const option = filtered[index];
      if (option) services.overlay.actOnPickerRow(option.value);
      return;
    }
    if (isPrintableFilterChar(key)) {
      key.preventDefault();
      setQuery((value) => value + key.sequence);
    }
  });

  const hints = [
    "↑↓/tab move",
    `enter ${request.selectLabel ?? (isHistory ? "resume" : "select")}`,
    request.adjustment?.hint,
    request.rowAction?.hint,
    request.descriptionLines !== undefined && pickerOptionText(filtered[selected]) ? VIEW_FULL_HINT : undefined,
    "esc close",
    "pg↑↓ scroll",
  ].filter(Boolean).join(" · ");
  return (
    <box style={{
      flexDirection: "column",
      width: size.width,
      height: size.height,
      marginTop: size.marginTop,
      border,
      borderStyle: "rounded",
      borderColor: theme.modalBorder,
      backgroundColor: bgColor(theme.background),
    }}>
      {showTitle ? (
        <text
          id="picker-title"
          selectable={false}
          content={centerChromeRow(request.title, innerW)}
          style={{ fg: theme.strongForeground, width: "100%", height: 1, flexShrink: 0 }}
        />
      ) : null}
      {showFilter ? (
        <text
          selectable={false}
          content={fitOneLine([
            `${query ? `filter: ${query}█` : "type to filter"} · ${filtered.length}/${request.options.length}`,
          ], innerW)}
          style={{
            fg: query ? theme.aqua : theme.magenta,
            height: 1,
            flexShrink: 0,
          }}
        />
      ) : null}
      <scrollbox
        id="picker-options"
        ref={scrollRef}
        viewportCulling
        scrollY
        scrollX={false}
        scrollbarOptions={HIDDEN_SCROLLBARS}
        verticalScrollbarOptions={HIDDEN_SCROLLBARS}
        horizontalScrollbarOptions={HIDDEN_SCROLLBARS}
        style={{ flexGrow: 1, flexShrink: 1, minHeight: 1, width: "100%", backgroundColor: bgColor(theme.background) }}
      >
        {filtered.length === 0 ? <text content="no matches" style={{ fg: theme.muted, height: 1 }} /> : null}
        <box key="before" style={{ height: window.before, flexShrink: 0 }} />
        {window.rows.map(({ itemIndex: index, lineIndex, line }) => {
          const option = filtered[index]!;
          if (line.heading || line.padding) {
            return (
              <box key={`${option.value}:${lineIndex}`} style={{ width: "100%", height: 1, flexShrink: 0 }}>
                <text selectable={false} wrapMode="none" style={{ fg: theme.accent, height: 1, attributes: TextAttributes.BOLD }}>
                  {line.text}
                </text>
              </box>
            );
          }
          const focused = index === selected;
          const firstLine = lineIndex === (items[index]?.leading ?? 0);
          const bg = optionRowBackground(theme, index, focused);
          const gutter = innerW >= 3 ? (focused && firstLine ? "❯ " : " ") : "";
          const icon = firstLine && option.icon && line.text.startsWith(option.icon) ? option.icon : undefined;
          const body = icon ? line.text.slice(icon.length) : line.text;
          const labelFg = option.active ? theme.strongForeground : theme.foreground;
          const bodyFg = focused ? theme.white : line.viewFull ? theme.accent : line.description ? theme.muted : labelFg;
          const inlineTail = !twoLineLayout && !line.description && option.description && body.endsWith(option.description)
            ? option.description
            : undefined;
          const inlineHead = inlineTail ? body.slice(0, body.length - inlineTail.length) : body;
          const inlineTailFg = focused ? theme.white : theme.muted;
          const ultra = firstLine && hasUltraEffect(option);
          const parts = firstLine && !line.description ? splitCurrentMarker(inlineHead, option) : { label: inlineHead, current: "", rest: "" };
          const head = ultra || parts.current
            ? <>
                {ultra ? ultraGlow(parts.label, theme).map((segment, position) => (
                  <span key={position} style={{ fg: segment.fg, bg, attributes: TextAttributes.BOLD }}>{segment.text}</span>
                )) : parts.label}
                {parts.current ? <span style={{ fg: focused ? theme.currentSelected : theme.current, bg }}>{parts.current}</span> : null}
                {parts.rest}
              </>
            : inlineHead;
          return (
            <box
              key={`${option.value}:${lineIndex}`}
              style={{
                width: "100%",
                height: 1,
                flexShrink: 0,
                flexDirection: "column",
                justifyContent: "center",
                backgroundColor: bg,
              }}
              onMouseMove={() => selectIndex(index)}
              onMouseDown={(event) => {
                event.preventDefault();
                event.stopPropagation();
                if (line.viewFull) viewFull(option.value);
                else services.overlay.selectPicker(option.value);
              }}
            >
              <text selectable={false} wrapMode="none" style={{ fg: bodyFg, bg, height: 1, flexShrink: 0 }}>
                {gutter ? <span style={{ fg: focused ? theme.white : theme.muted, bg }}>{gutter}</span> : null}
                {icon ? <span style={{ fg: ultra ? theme.aqua : focused ? theme.white : pickerToneColor(option.tone, theme), bg }}>{icon}</span> : null}
                {head}
                {inlineTail ? <span style={{ fg: inlineTailFg, bg }}>{inlineTail}</span> : null}
              </text>
            </box>
          );
        })}
        <box key="after" style={{ height: window.after, flexShrink: 0 }} />
      </scrollbox>
      {innerH >= 2 ? (
        <text
          selectable={false}
          content={fitOneLine([hints, "↑↓ move · pg↑↓ scroll · enter select · esc close", "↑↓ · enter · esc"], innerW)}
          style={{ fg: theme.muted, bg: bgColor(theme.background), width: "100%", height: 1, flexShrink: 0 }}
        />
      ) : null}
    </box>
  );
}

import { clipToWidth } from "../render/ansi-text.js";
import { draftAfterDeletion } from "../../ui-core/input/draft-deletion.js";
import type { PickerPosition, PickerRequest } from "../../ui-core/controllers/overlay-controller.js";
import {
  activeIndex,
  filterPickerOptions,
  optionIndex,
  pickerOptionText,
  type PickerOption,
} from "../../ui-core/rendering/picker-filter.js";
import type { InkTheme } from "../render/ink-theme.js";
import { emptyRow, filterRow } from "./list-rows.js";
import { windowCounter } from "./list-window.js";
import {
  layoutPickerOptions,
  pickerCursorStep,
  pickerScrollTop,
  pickerSelectionAfterScroll,
  type PickerItemLayout,
  type PickerLine,
} from "../../ui-core/rendering/picker-layout.js";
import { pickerToneColor } from "../../ui-core/rendering/picker-style.js";
import { hasUltraEffect, splitCurrentMarker, ultraGlow } from "../../ui-core/rendering/picker-accents.js";
import { VIEW_FULL_CHORD, VIEW_FULL_HINT } from "../../ui-core/rendering/view-full.js";
import { layoutWidth } from "../render/measure.js";
import { panelBodyHeight, panelBodyWidth, type PanelFrameInput } from "./panel-frame.js";
import { handled, unhandled, type PanelKeyResult } from "./panel-effect.js";

export interface PickerPanelState {
  readonly query: string;
  readonly cursor: number;
  readonly top: number;
  readonly freeScroll?: boolean | undefined;
}

export function pickerInitialState(request: PickerRequest, position?: PickerPosition): PickerPanelState {
  if (!position) return { query: "", cursor: activeIndex(request.options), top: 0 };
  return { query: position.query, cursor: optionIndex(pickerFiltered(request, position.query), position.value), top: 0 };
}

function pickerItems(request: PickerRequest, options: readonly PickerOption[], width: number): readonly PickerItemLayout[] {
  return layoutPickerOptions(options, width, pickerRowHeight(request) === 2, 0, request.descriptionLines);
}

export function pickerRowHeight(request: PickerRequest): 1 | 2 {
  return request.twoLine === true || request.historyStyle === true ? 2 : 1;
}

export function pickerFiltered(
  request: PickerRequest,
  query: string,
): readonly PickerOption[] {
  return filterPickerOptions(request.options, query, {
    searchDescription: request.searchDescription ?? request.historyStyle === true,
  });
}

export interface PickerKeyInput {
  readonly request: PickerRequest;
  readonly state: PickerPanelState;
  readonly chord: string;
  readonly text?: string | undefined;
  readonly rows: number;
  readonly columns?: number | undefined;
}

export function isPrintable(chord: string, text: string | undefined): boolean {
  if (text === undefined || text.length === 0) return false;
  if (/(?:^|\+)(?:ctrl|alt|meta|super|hyper)(?:\+|$)/.test(chord)) return false;
  return [...text].every((char) => char >= " " && char !== "\x7f");
}

function itemCapacity(rows: number, query: string): number {
  const height = panelBodyHeight(rows);
  return Math.max(1, height - (query.length > 0 && height > 1 ? 1 : 0));
}

function clampTop(items: readonly PickerItemLayout[], capacity: number, top: number): number {
  const last = items.at(-1);
  const max = Math.max(0, (last ? last.top + last.height : 0) - capacity);
  return Math.max(0, Math.min(top, max));
}

export interface PickerWheelInput {
  readonly request: PickerRequest;
  readonly state: PickerPanelState;
  readonly rows: number;
  readonly columns: number;
  readonly delta: number;
}

export function pickerWheel(input: PickerWheelInput): PickerPanelState {
  const { request, state } = input;
  const filtered = pickerFiltered(request, state.query);
  const capacity = itemCapacity(input.rows, state.query);
  const items = pickerItems(request, filtered, panelBodyWidth(input.columns));
  const cursor = Math.min(state.cursor, Math.max(0, filtered.length - 1));
  const from = state.freeScroll ? clampTop(items, capacity, state.top) : pickerScrollTop(items, cursor, capacity, state.top);
  const top = clampTop(items, capacity, from + input.delta);
  return top === from && state.freeScroll ? state : { ...state, top, freeScroll: true };
}

export function pickerKey(input: PickerKeyInput): PanelKeyResult<PickerPanelState> {
  const { request, state, chord } = input;
  const filtered = pickerFiltered(request, state.query);
  const count = filtered.length;
  const capacity = itemCapacity(input.rows, state.query);
  const items = pickerItems(request, filtered, panelBodyWidth(input.columns ?? 80));

  const move = (delta: number): PanelKeyResult<PickerPanelState> => {
    if (count === 0) return handled(state);
    const cursor = pickerCursorStep(request, state.cursor, delta, count);
    return handled({ ...state, cursor, top: pickerScrollTop(items, cursor, capacity, state.top), freeScroll: false });
  };

  const scroll = (delta: number): PanelKeyResult<PickerPanelState> => {
    const last = items.at(-1);
    const top = Math.max(0, Math.min(state.top + delta, (last ? last.top + last.height : 0) - capacity));
    const cursor = pickerSelectionAfterScroll(items, state.cursor, top, capacity);
    return handled({ ...state, cursor, top, freeScroll: false });
  };

  if (chord === "up" || chord === "shift+tab") return move(-1);
  if (chord === "down" || chord === "tab") return move(1);
  if (request.adjustment && (chord === "left" || chord === "right")) {
    const option = filtered[Math.min(state.cursor, Math.max(0, count - 1))];
    return option
      ? handled(state, { kind: "picker-adjust", value: option.value, direction: chord === "left" ? -1 : 1 })
      : handled(state);
  }
  if (chord === "pageup") return scroll(-capacity);
  if (chord === "pagedown") return scroll(capacity);
  if (chord === "left") return scroll(-1);
  if (chord === "right") return scroll(1);
  if (chord === "home") return move(-state.cursor);
  if (chord === "end") return move(count - 1 - state.cursor);
  if (chord === "enter") {
    const option = filtered[Math.min(state.cursor, Math.max(0, count - 1))];
    return option
      ? handled(state, { kind: "picker-select", value: option.value })
      : handled(state);
  }
  if (chord === VIEW_FULL_CHORD) {
    const option = filtered[Math.min(state.cursor, Math.max(0, count - 1))];
    return option
      ? handled(state, { kind: "picker-view-full", value: option.value, query: state.query })
      : handled(state);
  }
  const shortened = draftAfterDeletion(state.query, chord);
  if (shortened !== undefined) {
    return handled({ ...state, query: shortened, cursor: 0, top: 0, freeScroll: false });
  }
  if (request.rowAction && chord === request.rowAction.chord) {
    const option = filtered[Math.min(state.cursor, Math.max(0, count - 1))];
    return option
      ? handled(state, { kind: "picker-row-action", value: option.value })
      : handled(state);
  }
  if (isPrintable(chord, input.text)) {
    return handled({
      ...state,
      query: `${state.query}${input.text ?? ""}`,
      cursor: 0,
      top: 0,
      freeScroll: false,
    });
  }
  return unhandled(state);
}

export interface PickerViewInput {
  readonly ink: InkTheme;
  readonly columns: number;
  readonly rows: number;
  readonly request: PickerRequest;
  readonly state: PickerPanelState;
}

export interface PickerButton {
  readonly value: string;
  readonly row: number;
  readonly left: number;
  readonly width: number;
}

export interface PickerView {
  readonly frame: PanelFrameInput;
  readonly buttons: readonly PickerButton[];
  readonly top: number;
  readonly count: number;
}

function pickerHints(ink: InkTheme, request: PickerRequest, selected: PickerOption | undefined): readonly string[] {
  const accept = request.selectLabel ?? (request.historyStyle === true ? "resume" : "select");
  const hints = [
    `${ink.glyphs.scrollUp}${ink.glyphs.scrollDown}/tab move`,
    `${ink.glyphs.enter} ${accept}`,
  ];
  if (request.adjustment) hints.push(request.adjustment.hint);
  if (request.rowAction) hints.push(request.rowAction.hint);
  if (request.descriptionLines !== undefined && pickerOptionText(selected)) hints.push(VIEW_FULL_HINT);
  hints.push("esc cancel", "type to filter");
  hints.push(`pg${ink.glyphs.scrollUp}${ink.glyphs.scrollDown} scroll`);
  return hints;
}

function pickerLine(
  ink: InkTheme,
  option: PickerOption | undefined,
  line: PickerLine,
  offset: number,
  marker: string,
  twoLine: boolean,
): string {
  if (line.viewFull) return ink.fg("accent", `${marker}${line.text}`);
  if (line.description) return ink.style(`${marker}${line.text}`, { fg: "muted" });
  const icon = offset === 0 && option?.icon && line.text.startsWith(option.icon) ? option.icon : "";
  const text = line.text.slice(icon.length);
  const tail = !twoLine && option?.description && text.endsWith(option.description)
    ? option.description
    : "";
  const head = text.slice(0, text.length - tail.length);
  const ultra = offset === 0 && hasUltraEffect(option);
  const parts = offset === 0 ? splitCurrentMarker(head, option) : { label: head, current: "", rest: "" };
  const paintedIcon = icon ? ink.hex(ultra ? ink.theme.aqua : pickerToneColor(option?.tone, ink.theme), icon) : "";
  const paintedLabel = ultra
    ? ultraGlow(parts.label, ink.theme).map((segment) => ink.bold(ink.hex(segment.fg, segment.text))).join("")
    : ink.fg("foreground", parts.label);
  const paintedCurrent = parts.current ? ink.fg("current", parts.current) : "";
  const paintedRest = parts.rest ? ink.fg("foreground", parts.rest) : "";
  const paintedTail = tail ? ink.fg("muted", tail) : "";
  return `${marker}${paintedIcon}${paintedLabel}${paintedCurrent}${paintedRest}${paintedTail}`;
}

export function pickerView(input: PickerViewInput): PickerView {
  const { ink, request, state } = input;
  const width = panelBodyWidth(input.columns);
  const filtered = pickerFiltered(request, state.query);
  const count = filtered.length;
  const twoLine = pickerRowHeight(request) === 2;
  const bodyHeight = panelBodyHeight(input.rows);
  const filterRows = state.query.length > 0 && bodyHeight > 1 ? 1 : 0;
  const capacity = itemCapacity(input.rows, state.query);
  const items = pickerItems(request, filtered, width);
  const cursor = Math.min(state.cursor, Math.max(0, count - 1));
  const top = state.freeScroll ? clampTop(items, capacity, state.top) : pickerScrollTop(items, cursor, capacity, state.top);

  const body: string[] = [];
  const buttons: PickerButton[] = [];
  if (filterRows === 1) {
    body.push(filterRow(ink, width, "filter", `${state.query} ${ink.glyphs.separator} ${count}/${request.options.length}`, state.query ? "aqua" : "magenta"));
  }

  if (count === 0) {
    body.push(emptyRow(ink, width));
  } else {
    items.forEach((item, index) => {
      if (item.top + item.height <= top || item.top >= top + capacity) return;
      const active = index === cursor;
      const option = filtered[index];
      item.lines.forEach((line, lineIndex) => {
        if (item.top + lineIndex < top || item.top + lineIndex >= top + capacity) return;
        if (line.padding) {
          body.push("");
          return;
        }
        if (line.heading) {
          body.push(ink.style(clipToWidth(line.text, width), { fg: "accent", bold: true }));
          return;
        }
        const offset = lineIndex - (item.leading ?? 0);
        const marker = width >= 3 ? active && offset === 0 ? `${ink.glyphs.promptMark} ` : "  " : "";
        if (line.viewFull && option) {
          const label = line.text.trimStart();
          const left = layoutWidth(marker) + layoutWidth(line.text) - layoutWidth(label);
          buttons.push({ value: option.value, row: body.length, left, width: layoutWidth(label) });
        }
        if (active) {
          body.push(ink.selectedRow(`${marker}${line.text}`, width));
          return;
        }
        body.push(pickerLine(ink, option, line, offset, marker, twoLine));
      });
    });
  }

  return {
    frame: {
      ink,
      columns: input.columns,
      rows: input.rows,
      title: request.title,
      borderColor: "modalBorder",
      titleColor: "strongForeground",
      metaColor: "muted",
      counter: windowCounter(state.cursor, count),
      hints: pickerHints(ink, request, filtered[cursor]),
      body: body.slice(0, Math.max(0, bodyHeight)),
    },
    buttons: buttons.filter(({ row }) => row < bodyHeight),
    top,
    count,
  };
}

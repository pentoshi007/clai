import type { PickerOption } from "./picker-filter.js";
import { PICKER_CURRENT_SUFFIX } from "./picker-accents.js";
import { wrapPagerLine } from "./pager-chrome.js";
import { renderColumns } from "./text-width.js";
import { viewFullLabel } from "./view-full.js";

export interface PickerLine {
  readonly text: string;
  readonly description: boolean;
  readonly padding?: boolean;
  readonly heading?: boolean;
  readonly viewFull?: boolean;
}

export interface PickerItemLayout {
  readonly lines: readonly PickerLine[];
  readonly top: number;
  readonly height: number;
  readonly leading?: number;
}

export const SHORT_DESCRIPTION_LINES = 3;

const BLANK_LINE: PickerLine = { text: "", description: false, padding: true };

function groupHeading(option: PickerOption, previous: PickerOption | undefined): readonly PickerLine[] {
  if (!option.group || option.group === previous?.group) return [];
  const heading: PickerLine = { text: option.group, description: false, heading: true };
  return previous ? [BLANK_LINE, heading] : [heading];
}

const lineCache = new WeakMap<PickerOption, {
  width: number;
  twoLine: boolean;
  rowPadding: number;
  descriptionLines: number;
  contentLines: readonly PickerLine[];
}>();

function limitDescription(lines: readonly PickerLine[], limit: number, pad: string, width: number): readonly PickerLine[] {
  if (lines.length <= limit + 1) return lines;
  const label = viewFullLabel(width - pad.length);
  if (!label) return lines;
  return [...lines.slice(0, limit), { text: `${pad}${label}`, description: true, viewFull: true }];
}

export function layoutPickerOptions(
  options: readonly PickerOption[],
  width: number,
  twoLine: boolean,
  rowPadding = 0,
  descriptionLines = Number.POSITIVE_INFINITY,
): readonly PickerItemLayout[] {
  const textWidth = Math.max(1, width - (width >= 3 ? 2 : 0));
  let top = 0;
  return options.map((option, index) => {
    const cached = lineCache.get(option);
    let contentLines: readonly PickerLine[];
    if (cached?.width === width && cached.twoLine === twoLine && cached.rowPadding === rowPadding
      && cached.descriptionLines === descriptionLines) {
      contentLines = cached.contentLines;
    } else {
      const iconPrefix = option.icon ? `${option.icon} ` : "";
      const descriptionPad = " ".repeat(renderColumns(iconPrefix));
      const label = `${iconPrefix}${option.label}${option.active ? PICKER_CURRENT_SUFFIX : ""}`;
      const wrap = (text: string, description: boolean): PickerLine[] =>
        text.replace(/\r\n?/g, "\n").split("\n").flatMap((line) => {
          const pad = description ? descriptionPad : "";
          return wrapPagerLine(line, Math.max(1, textWidth - pad.length), { preserveWhitespace: true })
            .map((text) => ({ text: `${pad}${text}`, description }));
        });
      contentLines = twoLine
        ? [...wrap(label, false), ...limitDescription(wrap(option.description ?? "", true), descriptionLines, descriptionPad, textWidth)]
        : wrap(`${label}${option.description ? `  ${option.description}` : ""}`, false);
      lineCache.set(option, { width, twoLine, rowPadding, descriptionLines, contentLines });
    }
    const padded = index > 0 && rowPadding > 0
      ? [...Array.from({ length: rowPadding }, () => BLANK_LINE), ...contentLines]
      : contentLines;
    const heading = groupHeading(option, options[index - 1]);
    const lines = heading.length ? [...heading, ...contentLines] : padded;
    const item = { lines, top, height: lines.length, ...(heading.length ? { leading: heading.length } : {}) };
    top += item.height;
    return item;
  });
}

export function pickerScrollTop(
  items: readonly PickerItemLayout[],
  selected: number,
  height: number,
  previousTop: number,
): number {
  const item = items[selected];
  const last = items.at(-1);
  const max = Math.max(0, (last ? last.top + last.height : 0) - height);
  let top = Math.max(0, Math.min(previousTop, max));
  if (!item) return top;
  const bottom = item.top + item.height;
  if (item.height > height) {
    if (bottom <= top || item.top >= top + height) top = item.top;
  } else if (item.top < top) {
    top = item.top;
  } else if (bottom > top + height) {
    top = bottom - height;
  }
  return Math.min(top, max);
}

export function pickerItemAtRow(items: readonly PickerItemLayout[], row: number): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const item = items[middle]!;
    if (item.top + item.height <= row) low = middle + 1;
    else high = middle;
  }
  return Math.min(low, items.length - 1);
}

export function pickerItemFullyVisible(item: PickerItemLayout | undefined, top: number, capacity: number): boolean {
  if (!item) return false;
  if (item.height > capacity) return item.top < top + capacity && item.top + item.height > top;
  return item.top >= top && item.top + item.height <= top + capacity;
}

export function pickerSelectionAfterScroll(
  items: readonly PickerItemLayout[],
  selected: number,
  top: number,
  capacity: number,
): number {
  if (!items.length || pickerItemFullyVisible(items[selected], top, capacity)) return selected;
  const first = Math.max(0, pickerItemAtRow(items, top));
  return pickerItemFullyVisible(items[first], top, capacity) || first + 1 >= items.length ? first : first + 1;
}

export function pickerWindow(
  items: readonly PickerItemLayout[],
  top: number,
  height: number,
  overscan = 2,
): {
  before: number;
  after: number;
  rows: Array<{ itemIndex: number; lineIndex: number; line: PickerLine }>;
} {
  const last = items.at(-1);
  const total = last ? last.top + last.height : 0;
  const viewport = Math.max(1, Math.floor(height));
  const start = Math.max(0, Math.min(Math.floor(top), total - viewport));
  const before = Math.max(0, start - overscan);
  const end = Math.min(total, start + viewport + overscan);
  const rows: Array<{ itemIndex: number; lineIndex: number; line: PickerLine }> = [];
  for (let itemIndex = Math.max(0, pickerItemAtRow(items, before)); itemIndex < items.length; itemIndex++) {
    const item = items[itemIndex]!;
    if (item.top >= end) break;
    const firstLine = Math.max(0, before - item.top);
    const lastLine = Math.min(item.height, end - item.top);
    for (let lineIndex = firstLine; lineIndex < lastLine; lineIndex++) {
      rows.push({ itemIndex, lineIndex, line: item.lines[lineIndex]! });
    }
  }
  return { before, after: total - end, rows };
}

export function pickerCursorStep(
  request: { readonly historyStyle?: boolean | undefined },
  index: number,
  delta: number,
  count: number,
): number {
  if (count <= 0) return 0;
  const next = index + delta;
  if (request.historyStyle === true) return Math.max(0, Math.min(count - 1, next));
  return ((next % count) + count) % count;
}

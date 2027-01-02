import { graphemes, plainText } from "../render/ansi-text.js";
import { layoutWidth } from "../render/measure.js";
import { softWrapJoint } from "./soft-wrap.js";

const AUTO_SCROLL_INTERVAL_MS = 50;

export interface LineRange {
  readonly line: number;
  readonly start: number;
  readonly end: number;
}

export interface PanelPosition {
  readonly line: number;
  readonly offset: number;
}

export interface PanelSelectionRange {
  readonly start: PanelPosition;
  readonly end: PanelPosition;
}

export interface PanelSurface {
  readonly lines: readonly string[];
  readonly offset: number;
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly scrollable: boolean;
  readonly source?: string | undefined;
  readonly decorations?: readonly LineRange[] | undefined;
}

interface Pointer {
  readonly x: number;
  readonly y: number;
}

export interface PanelSelectionDeps {
  readonly scroll: (direction: 1 | -1) => void;
}

function samePosition(a: PanelPosition, b: PanelPosition): boolean {
  return a.line === b.line && a.offset === b.offset;
}

function precedes(a: LineRange, b: LineRange): boolean {
  return a.line < b.line || (a.line === b.line && a.start < b.start);
}

export function selectedLineRange(
  range: PanelSelectionRange | undefined,
  line: number,
  length: number,
): { readonly start: number; readonly end: number } | undefined {
  if (!range || line < range.start.line || line > range.end.line) return undefined;
  const start = line === range.start.line ? range.start.offset : 0;
  const end = line === range.end.line ? Math.min(range.end.offset, length) : length;
  return end > start ? { start, end } : undefined;
}

function rangeBetween(pressed: LineRange, current: LineRange): PanelSelectionRange | undefined {
  const [first, last] = precedes(current, pressed) ? [current, pressed] : [pressed, current];
  const start = { line: first.line, offset: first.start };
  const end = { line: last.line, offset: last.end };
  return samePosition(start, end) ? undefined : { start, end };
}

function cellAt(line: number, text: string, column: number): LineRange {
  const target = Math.max(0, column);
  let width = 0;
  let offset = 0;
  for (const grapheme of graphemes(text)) {
    width += layoutWidth(grapheme);
    if (target < width) return { line, start: offset, end: offset + grapheme.length };
    offset += grapheme.length;
  }
  return { line, start: offset, end: offset };
}

export class PanelSelection {
  private surface: PanelSurface | undefined;
  private range: PanelSelectionRange | undefined;
  private pressed: LineRange | undefined;
  private pointer: Pointer = { x: 0, y: 0 };
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly deps: PanelSelectionDeps) {}

  getSnapshot = (): PanelSelectionRange | undefined => this.range;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  get dragging(): boolean {
    return this.pressed !== undefined;
  }

  show(surface: PanelSurface): void {
    const previous = this.surface;
    this.surface = surface;
    if (previous && previous.lines !== surface.lines && this.selectionChanged(previous, surface)) {
      this.finish();
      this.setRange(undefined);
      return;
    }
    if (this.timer) this.extend();
  }

  hide(): void {
    this.surface = undefined;
    this.finish();
    this.setRange(undefined);
  }

  lineAt(x: number, y: number): { readonly lines: readonly string[]; readonly line: number; readonly column: number } | undefined {
    const surface = this.surface;
    if (!surface || !this.contains(surface, x, y)) return undefined;
    return { lines: surface.lines, line: surface.offset + y - surface.top, column: x - surface.left };
  }

  press(x: number, y: number): boolean {
    this.finish();
    this.setRange(undefined);
    const surface = this.surface;
    if (!surface || !this.contains(surface, x, y)) return false;
    this.pointer = { x, y };
    this.pressed = this.cellAtPointer(surface);
    return this.pressed !== undefined;
  }

  drag(x: number, y: number): void {
    if (!this.pressed) return;
    this.pointer = { x, y };
    this.extend();
    this.updateAutoScroll();
  }

  release(x: number, y: number): string {
    if (!this.pressed) return "";
    this.pointer = { x, y };
    this.extend();
    this.finish();
    return this.selectedText();
  }

  finish(): void {
    this.pressed = undefined;
    this.stopAutoScroll();
  }

  dispose(): void {
    this.finish();
    this.surface = undefined;
    this.range = undefined;
    this.listeners.clear();
  }

  selectedText(): string {
    const { surface, range } = this;
    if (!surface || !range) return "";
    let text = "";
    for (let line = range.start.line; line <= range.end.line; line += 1) {
      const plain = plainText(surface.lines[line] ?? "");
      const span = selectedLineRange(range, line, plain.length);
      const row = span ? this.withoutDecorations(surface, line, plain, span.start, span.end) : "";
      if (line === range.start.line) {
        text = row;
        continue;
      }
      const joint = softWrapJoint(plainText(surface.lines[line - 1] ?? ""), plain, surface.width, surface.source);
      text = joint === "\n" ? `${text}\n${row}` : `${text.trimEnd()}${joint}${row.trimStart()}`;
    }
    return text
      .split("\n")
      .map((row) => row.trimEnd())
      .join("\n");
  }

  private withoutDecorations(surface: PanelSurface, line: number, plain: string, start: number, end: number): string {
    const hidden = (surface.decorations ?? []).filter((decoration) => decoration.line === line);
    let text = "";
    let position = start;
    for (const decoration of hidden) {
      text += plain.slice(position, Math.max(position, Math.min(end, decoration.start)));
      position = Math.max(position, Math.min(end, decoration.end));
    }
    return text + plain.slice(position, end);
  }

  private contains(surface: PanelSurface, x: number, y: number): boolean {
    return y >= surface.top && y < surface.top + surface.height && x >= surface.left - 1 && x <= surface.left + surface.width;
  }

  private cellAtPointer(surface: PanelSurface): LineRange | undefined {
    if (surface.lines.length === 0) return undefined;
    const row = this.pointer.y - surface.top;
    const line = surface.offset + Math.max(0, Math.min(surface.height - 1, row));
    const last = surface.lines.length - 1;
    const text = plainText(surface.lines[Math.min(line, last)] ?? "").trimEnd();
    if (line > last) return { line: last, start: text.length, end: text.length };
    const column = row < 0 ? 0 : row >= surface.height ? Number.POSITIVE_INFINITY : this.pointer.x - surface.left;
    return cellAt(line, text, column);
  }

  private extend(): void {
    const { surface, pressed } = this;
    if (!surface || !pressed) return;
    const current = this.cellAtPointer(surface);
    if (!current) return;
    const unmoved = !this.range && current.line === pressed.line && current.start === pressed.start;
    if (!unmoved) this.setRange(rangeBetween(pressed, current));
  }

  private scrollDirection(): 1 | -1 | undefined {
    const surface = this.surface;
    if (!surface?.scrollable) return undefined;
    if (this.pointer.y < surface.top) return -1;
    return this.pointer.y >= surface.top + surface.height ? 1 : undefined;
  }

  private updateAutoScroll(): void {
    if (this.scrollDirection() === undefined) {
      this.stopAutoScroll();
      return;
    }
    if (this.timer) return;
    this.timer = setInterval(() => {
      const direction = this.scrollDirection();
      if (direction) this.deps.scroll(direction);
    }, AUTO_SCROLL_INTERVAL_MS);
    this.timer.unref?.();
  }

  private stopAutoScroll(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private selectionChanged(previous: PanelSurface, next: PanelSurface): boolean {
    const first = this.range?.start.line ?? this.pressed?.line;
    if (first === undefined) return false;
    const last = this.range?.end.line ?? first;
    for (let line = first; line <= last; line += 1) {
      if (previous.lines[line] === next.lines[line]) continue;
      if (plainText(previous.lines[line] ?? "") !== plainText(next.lines[line] ?? "")) return true;
    }
    return false;
  }

  private setRange(range: PanelSelectionRange | undefined): void {
    const current = this.range;
    if (current === range) return;
    if (current && range && samePosition(current.start, range.start) && samePosition(current.end, range.end)) return;
    this.range = range;
    for (const listener of this.listeners) listener();
  }
}

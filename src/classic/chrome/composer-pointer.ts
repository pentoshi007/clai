import { displayWidth } from "../render/measure.js";
import type { TextRange } from "./composer-selection.js";
import { boundaries, type EditorState } from "./editor-model.js";
import type { EditorLayout, VisualRow } from "./editor-view.js";

export interface ComposerPointerView {
  readonly state: EditorState;
  readonly layout: EditorLayout;
  readonly scrollTop: number;
  readonly height: number;
}

export interface ComposerPointerGeometry {
  readonly left: number;
  readonly top: number;
}

export interface ComposerPress {
  readonly text: string;
  readonly cell: TextRange;
}

function cellInRow(row: VisualRow, column: number): TextRange {
  const target = Math.max(0, column);
  const bounds = boundaries(row.text);
  let width = 0;
  for (let index = 1; index < bounds.length; index += 1) {
    const from = bounds[index - 1]!;
    const to = bounds[index]!;
    width += displayWidth(row.text.slice(from, to));
    if (target < width) return { start: row.start + from, end: row.start + to };
  }
  return { start: row.end, end: row.end };
}

export function composerCellAtPointer(
  view: ComposerPointerView,
  geometry: ComposerPointerGeometry,
  x: number,
  y: number,
): TextRange | undefined {
  const rowIndex = y - geometry.top;
  if (rowIndex < 0 || rowIndex >= view.height || x < geometry.left - 2 || x > geometry.left + view.layout.width) return undefined;
  const row = view.layout.rows[view.scrollTop + rowIndex];
  const end = view.state.text.length;
  return row ? cellInRow(row, x - geometry.left) : { start: end, end };
}

export function nearestComposerCell(
  view: ComposerPointerView,
  geometry: ComposerPointerGeometry,
  x: number,
  y: number,
): TextRange {
  const rowIndex = Math.max(-1, Math.min(view.height, y - geometry.top));
  const lastRow = view.layout.rows.length - 1;
  const row = view.layout.rows[Math.max(0, Math.min(lastRow, view.scrollTop + rowIndex))]!;
  return cellInRow(row, x - geometry.left);
}

export function composerCursorAtPointer(
  view: ComposerPointerView,
  geometry: ComposerPointerGeometry,
  x: number,
  y: number,
): number | undefined {
  return composerCellAtPointer(view, geometry, x, y)?.start;
}

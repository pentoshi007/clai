import { CliRenderer, RGBA, TextBufferRenderable, type Renderable } from "@opentui/core";
import { anchorTableSelection, tableSelectionFocus } from "../components/transcript/table-cell-selection.js";

export interface CellPoint {
  readonly x: number;
  readonly y: number;
}

export function inclusiveSelectionFocus(anchor: CellPoint, focus: CellPoint): CellPoint {
  const forward = focus.y > anchor.y || (focus.y === anchor.y && focus.x > anchor.x);
  return forward ? { x: focus.x + 1, y: focus.y } : focus;
}

let patched = false;
let selectionBg = RGBA.fromHex("#2563EB");
let selectionFg = RGBA.fromHex("#FFFFFF");

/**
 * Without explicit colors OpenTUI paints a selection by swapping each cell's
 * foreground and background. The transcript sits on the terminal's own
 * background, so the swapped foreground becomes the terminal's default text
 * color, which can match the text being selected (green on green). Text
 * without its own selection colors therefore uses these fixed ones.
 */
export function setDefaultSelectionColors(bg: string, fg: string): void {
  selectionBg = RGBA.fromHex(bg);
  selectionFg = RGBA.fromHex(fg);
}

type SelectionColorSlots = { _selectionBg?: RGBA | undefined; _selectionFg?: RGBA | undefined };

function fillSelectionColors(node: SelectionColorSlots): void {
  if (node._selectionBg !== undefined || node._selectionFg !== undefined) return;
  node._selectionBg = selectionBg;
  node._selectionFg = selectionFg;
}
const selectionPress = new WeakMap<NonNullable<ReturnType<CliRenderer["getSelection"]>>, CellPoint>();

function mousePosition(renderer: CliRenderer): CellPoint {
  return (renderer as unknown as { readonly _latestPointer: CellPoint })._latestPointer;
}

export function patchOpenTuiSelection(): void {
  if (patched) return;
  patched = true;

  const textProto = TextBufferRenderable.prototype as unknown as {
    onSelectionChanged(this: SelectionColorSlots, selection: unknown): boolean;
    updateLocalSelection(this: SelectionColorSlots, selection: unknown): boolean;
  };
  for (const method of ["onSelectionChanged", "updateLocalSelection"] as const) {
    const original = textProto[method];
    textProto[method] = function (selection) {
      fillSelectionColors(this);
      return original.call(this, selection);
    };
  }

  const proto = CliRenderer.prototype as unknown as {
    startSelection: CliRenderer["startSelection"];
    updateSelection(
      this: CliRenderer,
      current: Renderable | undefined,
      x: number,
      y: number,
      options?: { finishDragging?: boolean },
    ): void;
    finishSelection(this: CliRenderer): void;
  };
  const startSelection = proto.startSelection;
  proto.startSelection = function (this: CliRenderer, renderable, x, y) {
    startSelection.call(this, renderable, x, y);
    const selection = this.getSelection();
    if (!selection) return;
    selectionPress.set(selection, { ...mousePosition(this) });
    anchorTableSelection(selection, renderable);
  };

  const updateSelection = proto.updateSelection;
  proto.updateSelection = function (current, x, y, options) {
    const selection = this.getSelection();
    if (!selection) return;
    const cell = tableSelectionFocus(selection, x, y);
    if (cell === null) return this.clearSelection();
    const focus = inclusiveSelectionFocus(selection.anchor, cell ?? { x, y });
    updateSelection.call(this, cell?.node ?? current, focus.x, focus.y, options);
  };

  const finishSelection = proto.finishSelection;
  proto.finishSelection = function () {
    const selection = this.getSelection();
    if (!selection?.isDragging) return;
    const press = selectionPress.get(selection);
    const release = mousePosition(this);
    const moved = press && (press.x !== release.x || press.y !== release.y);
    if (moved || !selection.isStart) this.requestSelectionUpdate();
    finishSelection.call(this);
    if (this.getSelection() === selection && selection.getSelectedText().length === 0) {
      this.clearSelection();
    }
  };
}

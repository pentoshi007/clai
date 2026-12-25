import { deletionUnit } from "../../ui-core/input/draft-deletion.js";
import { replaceRange, type EditorState } from "./editor-model.js";

export interface ComposerSelection {
  readonly anchor: number;
  readonly focus: number;
}

export interface TextRange {
  readonly start: number;
  readonly end: number;
}

export function selectedRange(selection: ComposerSelection | undefined): TextRange | undefined {
  if (!selection || selection.anchor === selection.focus) return undefined;
  return {
    start: Math.min(selection.anchor, selection.focus),
    end: Math.max(selection.anchor, selection.focus),
  };
}

export function selectionBetweenCells(pressed: TextRange, current: TextRange): ComposerSelection {
  return current.start < pressed.start
    ? { anchor: pressed.end, focus: current.start }
    : { anchor: pressed.start, focus: current.end };
}

export function withoutSelection(state: EditorState, selection: ComposerSelection | undefined): EditorState {
  const range = selectedRange(selection);
  return range ? replaceRange(state, range.start, range.end, "") : state;
}

export function deletesSelection(chord: string): boolean {
  return deletionUnit(chord) !== undefined || chord === "delete" || chord.endsWith("+delete");
}

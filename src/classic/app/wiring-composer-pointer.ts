import { composerCellAtPointer, nearestComposerCell } from "../chrome/composer-pointer.js";
import { selectionBetweenCells } from "../chrome/composer-selection.js";
import type { MouseEvent } from "../input/key-event.js";
import { copySelectedText } from "./selection-copy.js";
import { cancelTranscriptPointer } from "./wiring-selection.js";
import type { WiringHost } from "./wiring-types.js";

function composerBlocked(host: WiringHost): boolean {
  return host.panels.isOpen() || host.services.focus.hasOverlay() || host.services.focus.inputCaptured;
}

export function cancelComposerPointer(host: WiringHost): void {
  host.composerPress = undefined;
}

function extendComposerSelection(host: WiringHost, event: MouseEvent): void {
  const press = host.composerPress;
  const view = host.composerPointerView;
  const geometry = host.composerPointerGeometry;
  if (!press || !view || !geometry) return;
  if (press.text !== host.composer.text || view.state.text !== press.text) {
    cancelComposerPointer(host);
    return;
  }
  const cell = nearestComposerCell(view, geometry, event.x, event.y);
  const moved = cell.start !== press.cell.start;
  if (!moved && !host.composer.getSnapshot().selection) return;
  if (moved) host.services.selection.clear();
  const { anchor, focus } = selectionBetweenCells(press.cell, cell);
  host.composer.select(anchor, focus);
  host.schedulePaint(true);
}

function handleComposerGesture(host: WiringHost, event: MouseEvent): void {
  if (composerBlocked(host)) {
    cancelComposerPointer(host);
    return;
  }
  extendComposerSelection(host, event);
  if (!event.release) return;
  if (host.composerPress) void copySelectedText(host.services, host.composer.selectedText());
  cancelComposerPointer(host);
}

export function handleComposerMouse(host: WiringHost, event: MouseEvent): boolean {
  if (host.composerPress && (event.release || (event.drag && event.button === "left"))) {
    handleComposerGesture(host, event);
    return true;
  }
  if (event.scroll || event.button !== "left" || composerBlocked(host)) return false;
  const view = host.composerPointerView;
  const geometry = host.composerPointerGeometry;
  if (!view || !geometry) return false;
  const cell = composerCellAtPointer(view, geometry, event.x, event.y);
  if (!cell) {
    if (!event.drag && !event.release) host.composer.clearSelection();
    return false;
  }
  if (event.release || event.drag) return true;
  cancelTranscriptPointer(host);
  host.services.focus.focusRegion("composer");
  if (view.state.text === host.composer.text) {
    host.composer.setCursor(cell.start);
    host.composerPress = { text: view.state.text, cell };
  }
  host.schedulePaint(true);
  return true;
}

import { notify } from "../../ui-core/notify.js";
import type { MouseEvent } from "../input/key-event.js";
import { cellAtTranscriptPointer, confineToTableCell } from "../feed/transcript-selection.js";
import { WHEEL_SCROLL_ROWS } from "./wiring-feed-scroll.js";
import type { WiringHost } from "./wiring-types.js";

function pointerCell(host: WiringHost, clamp: boolean): WiringHost["selectionPointerCell"] {
  const window = host.selectionWindow;
  if (!window) return undefined;
  const cell = cellAtTranscriptPointer(window, host.selectionPointerX, host.selectionPointerY, host.selectionGeometry, clamp);
  const pressed = host.selectionPointerCell;
  const document = host.selectionDocumentValue;
  return cell && pressed && document ? confineToTableCell(document, pressed, cell) : cell;
}

function stopAutoScroll(host: WiringHost): void {
  if (!host.selectionAutoScrollTimer) return;
  clearInterval(host.selectionAutoScrollTimer);
  host.selectionAutoScrollTimer = undefined;
}

export function cancelTranscriptPointer(host: WiringHost): void {
  if (!host.selectionPointerCell) return;
  stopAutoScroll(host);
  host.selectionPointerCell = undefined;
  host.selectionPointerMoved = false;
  host.services.selection.finishDrag();
  host.services.focus.focusRegion("composer");
}

function updateAutoScroll(host: WiringHost): void {
  const window = host.selectionWindow;
  if (!window || !host.selectionPointerCell || !host.selectionPointerMoved) return;
  const relativeY = host.selectionPointerY - host.selectionGeometry.top;
  if (relativeY <= 0) host.scrollFeed(WHEEL_SCROLL_ROWS);
  else if (relativeY >= window.viewportRows) host.scrollFeed(-WHEEL_SCROLL_ROWS);
  else return;
  const cell = pointerCell(host, true);
  if (!cell) return;
  host.services.selection.dragCellTo("transcript", host.selectionPointerCell, cell, {
    x: host.selectionPointerX,
    y: host.selectionPointerY,
  });
  host.schedulePaint();
}

function ensureAutoScroll(host: WiringHost): void {
  const window = host.selectionWindow;
  if (!window || !host.selectionPointerMoved) return;
  const relativeY = host.selectionPointerY - host.selectionGeometry.top;
  if (relativeY > 0 && relativeY < window.viewportRows) {
    stopAutoScroll(host);
    return;
  }
  if (host.selectionAutoScrollTimer) return;
  host.selectionAutoScrollTimer = setInterval(() => updateAutoScroll(host), 50);
  host.selectionAutoScrollTimer.unref?.();
}

async function copySelection(host: WiringHost): Promise<void> {
  const result = await host.services.selection.copy();
  if (result.status === "copied") {
    notify(host.services, "Copied selection", { level: "success", key: "copy", durationMs: 1800 });
  } else if (result.status === "empty") {
    notify(host.services, "Nothing to copy", { key: "copy", durationMs: 1800 });
  } else {
    notify(host.services, "Copy failed", { level: "warn", key: "copy", durationMs: 1800 });
  }
}

function releaseTranscriptSelection(
  host: WiringHost,
  cell: WiringHost["selectionPointerCell"],
): void {
  const pressed = host.selectionPointerCell;
  if (!pressed) return;
  const wasDragging = host.selectionPointerMoved;
  stopAutoScroll(host);
  host.selectionPointerCell = undefined;
  host.selectionPointerMoved = false;
  if (cell) {
    const changedCell = cell.start.blockId !== pressed.start.blockId || cell.start.offset !== pressed.start.offset;
    if (changedCell && !wasDragging) host.services.selection.beginDrag("transcript", pressed.start);
    if (changedCell || wasDragging) host.services.selection.dragCellTo("transcript", pressed, cell);
  }
  host.services.selection.finishDrag();
  if (cell && host.services.selection.hasSelection()) void copySelection(host);
  host.services.focus.focusRegion("composer");
  host.schedulePaint();
}

function handleTranscriptSelection(host: WiringHost, event: MouseEvent): void {
  const window = host.selectionWindow;
  if (!window || host.panels.isOpen()) {
    cancelTranscriptPointer(host);
    return;
  }
  host.selectionPointerX = event.x;
  host.selectionPointerY = event.y;
  const cell = pointerCell(host, host.selectionPointerCell !== undefined);
  if (event.release) {
    releaseTranscriptSelection(host, cell);
    return;
  }
  if (!cell) return;
  host.services.focus.focusRegion("composer");
  if (!event.drag) {
    stopAutoScroll(host);
    host.selectionPointerCell = cell;
    host.selectionPointerMoved = false;
    host.services.selection.click("transcript", cell.start);
    host.schedulePaint();
    return;
  }
  const pressed = host.selectionPointerCell;
  if (!pressed) return;
  if (!host.selectionPointerMoved) {
    host.services.selection.beginDrag("transcript", pressed.start, event);
  }
  host.services.selection.dragCellTo("transcript", pressed, cell, event);
  host.selectionPointerMoved = true;
  ensureAutoScroll(host);
  updateAutoScroll(host);
  host.schedulePaint();
}

export function handleTranscriptMouse(host: WiringHost, event: MouseEvent): void {
  if (event.scroll === undefined) {
    if (event.button === "left" || (event.release && event.button === "none")) {
      handleTranscriptSelection(host, event);
    }
    return;
  }
  if (host.panels.isOpen()) {
    host.panels.handleWheel(event.scroll === "down" ? 1 : -1, WHEEL_SCROLL_ROWS);
    host.schedulePaint();
    return;
  }
  host.wheel.push(event.scroll === "up" ? 1 : -1, host.now());
  host.schedulePaint(true);
}

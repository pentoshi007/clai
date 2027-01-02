import { codeBlockCopyAt } from "../../ui-core/rendering/code-block-copy.js";
import { copyCodeBlock } from "../../ui-core/actions/copy-code-block.js";
import { plainText } from "../render/ansi-text.js";
import type { TranscriptPointerGeometry } from "../feed/transcript-selection.js";
import type { TranscriptWindow } from "../feed/transcript-window.js";
import type { MouseEvent } from "../input/key-event.js";
import type { WiringHost } from "./wiring-types.js";

const pressed = new WeakSet<WiringHost>();

export function codeBlockAtTranscriptPointer(
  window: TranscriptWindow,
  x: number,
  y: number,
  geometry: TranscriptPointerGeometry,
): string | undefined {
  const row = window.rows[y - geometry.top];
  if (!row || row.lineIndex === undefined) return undefined;
  const lines = (row.block.lines ?? []).map(plainText);
  return codeBlockCopyAt(lines, row.lineIndex, x - geometry.left);
}

function codeBlockInFormattedPager(host: WiringHost, event: MouseEvent): string | undefined {
  const snapshot = host.panels.getSnapshot();
  if (snapshot.kind !== "pager" || snapshot.pager.format !== "formatted") return undefined;
  const hit = host.panelSelection.lineAt(event.x, event.y);
  return hit && codeBlockCopyAt(hit.lines.slice(hit.line).map(plainText), 0, hit.column);
}

function codeBlockAtPointer(host: WiringHost, event: MouseEvent): string | undefined {
  if (host.contextLimitEditingValue) return undefined;
  if (host.panels.isOpen()) return codeBlockInFormattedPager(host, event);
  return host.selectionWindow && codeBlockAtTranscriptPointer(host.selectionWindow, event.x, event.y, host.selectionGeometry);
}

export function handleCodeCopyMouse(host: WiringHost, event: MouseEvent): boolean {
  if (pressed.has(host) && (event.release || event.drag)) {
    if (event.release) pressed.delete(host);
    return true;
  }
  if (event.scroll || event.release || event.drag || event.button !== "left") return false;
  pressed.delete(host);
  const code = codeBlockAtPointer(host, event);
  if (code === undefined) return false;
  pressed.add(host);
  host.selectionPointerCell = undefined;
  host.selectionPointerMoved = false;
  copyCodeBlock(host.services, code);
  host.schedulePaint();
  return true;
}

import type { MouseEvent } from "../input/key-event.js";
import { copySelectedText } from "./selection-copy.js";
import type { WiringHost } from "./wiring-types.js";

export function handlePanelSelectionMouse(host: WiringHost, event: MouseEvent): boolean {
  const selection = host.panelSelection;
  if (event.scroll) return false;
  if (event.release) {
    if (!selection.dragging) return false;
    void copySelectedText(host.services, selection.release(event.x, event.y));
    return true;
  }
  if (event.button !== "left") return false;
  if (event.drag) {
    if (!selection.dragging) return false;
    selection.drag(event.x, event.y);
    return true;
  }
  return host.panels.isOpen() && selection.press(event.x, event.y);
}

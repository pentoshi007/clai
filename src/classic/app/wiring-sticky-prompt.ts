import type { MouseEvent } from "../input/key-event.js";
import { offsetForTranscriptAnchor, totalTranscriptRows } from "../feed/transcript-window.js";
import { cancelTranscriptPointer } from "./wiring-selection.js";
import type { WiringHost } from "./wiring-types.js";

type HitRegion = NonNullable<WiringHost["stickyPromptHitRegion"]>;
const pressed = new WeakMap<WiringHost, { readonly region: HitRegion; moved: boolean }>();

function jumpToPrompt(host: WiringHost, blockKey: string): void {
  const budget = host.feedViewportRows || host.selectionWindow?.viewportRows || Math.max(1, Math.floor(host.rows / 2));
  const top = offsetForTranscriptAnchor(host.feedBlocks, budget, { blockKey, lineIndex: 0 });
  if (top === undefined) return;
  const maxOffset = Math.max(0, totalTranscriptRows(host.feedBlocks) - budget);
  host.wheel.stop();
  host.services.selection.clear();
  host.liveOffsetValue = Math.max(0, Math.min(maxOffset, top));
  host.feedNavigationVersion += 1;
  host.schedulePaint(true);
}

/** A click on the pinned prompt row scrolls the transcript back to that prompt. */
export function handleStickyPromptMouse(host: WiringHost, event: MouseEvent): boolean {
  const region = host.stickyPromptHitRegion;
  if (!region || host.panels.isOpen() || host.services.focus.hasOverlay() || host.services.focus.inputCaptured) {
    pressed.delete(host);
    return false;
  }
  if (event.scroll || event.button !== "left") return false;
  const inside = event.y === region.top && event.x >= region.left && event.x < region.left + region.width;
  const pending = pressed.get(host);
  if (event.release) {
    pressed.delete(host);
    if (!pending) return false;
    if (inside && !pending.moved && pending.region.blockKey === region.blockKey) {
      cancelTranscriptPointer(host);
      jumpToPrompt(host, region.blockKey);
    }
    return true;
  }
  if (event.drag) {
    if (!pending) return false;
    pending.moved = true;
    return true;
  }
  pressed.delete(host);
  if (!inside) return false;
  cancelTranscriptPointer(host);
  pressed.set(host, { region, moved: false });
  return true;
}

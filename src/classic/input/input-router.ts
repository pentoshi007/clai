import type { ActionContext, ActionId } from "../../ui-core/actions/action-id.js";
import type { ActionRouter } from "../../ui-core/actions/action-router.js";
import { resolveContextFreeAction } from "../../ui-core/actions/context-free.js";
import type { FocusController } from "../../ui-core/controllers/focus-controller.js";
import type { CancelLadder } from "./cancel-ladder.js";
import { chordFromKey } from "./chord-from-key.js";
import { keyEvent, type DecodedEvent, type KeyEvent, type MouseEvent } from "./key-event.js";

const BLOCKING_CONTEXTS: ReadonlySet<ActionContext> = new Set(["secret", "modal"]);

const OVERLAY_CONTEXTS: ReadonlySet<ActionContext> = new Set([
  "secret",
  "modal",
  "picker",
  "pager",
  "jobs",
  "transcript-search",
]);

export interface InputRouterDeps {
  readonly focus: FocusController;
  readonly router: ActionRouter;
  readonly ladder: CancelLadder;
  readonly onAction: (action: ActionId, chord: string, key: KeyEvent) => void;
  readonly onPanelKey: (key: KeyEvent, chord: string, context: ActionContext) => void;
  readonly onText: (text: string) => void;
  readonly onPaste: (text: string) => void;
  readonly onSearchKey?: ((key: KeyEvent, chord: string) => boolean) | undefined;
  readonly onOverlayEscape?: (() => boolean) | undefined;
  readonly onMouse: (event: MouseEvent) => void;
  readonly onKeyboardInput?: (() => void) | undefined;
  readonly onToast: (text: string) => void;
  readonly closeOverlay: () => void;
  readonly dismissBlockingPrompt: () => boolean;
  readonly dismissCompletion?: (() => boolean) | undefined;
  readonly acceptsPaste: () => boolean;
  readonly acceptsText: () => boolean;
  readonly hasSelection: () => boolean;
  readonly editsDraft?: (() => boolean) | undefined;
  readonly contextLimitEditing?: (() => boolean) | undefined;
  readonly onContextLimitStart?: (() => void) | undefined;
  readonly onContextLimitKey?: ((key: KeyEvent, chord: string) => void) | undefined;
  readonly onContextLimitPaste?: ((text: string) => void) | undefined;
  readonly onQueueToggle?: (() => void) | undefined;
}

export class InputRouter {
  constructor(private readonly deps: InputRouterDeps) {}

  handle(event: DecodedEvent): void {
    if (event.type === "text") {
      this.routeKey(keyEvent("", {}, event.text));
      return;
    }
    if (event.type === "paste") {
      this.deps.onKeyboardInput?.();
      if (this.deps.contextLimitEditing?.() === true) {
        this.deps.onContextLimitPaste?.(event.text);
      } else if (this.deps.acceptsPaste()) this.deps.onPaste(event.text);
      else this.deps.onToast("paste ignored · focus the input first");
      return;
    }
    if (event.type === "mouse") {
      this.deps.onMouse(event.event);
      return;
    }
    this.routeKey(event.key);
  }

  handleAll(events: readonly DecodedEvent[]): void {
    for (const event of events) this.handle(event);
  }

  private resolveWindowsBackspace(key: KeyEvent): KeyEvent {
    const sharesByteWithCtrlH = key.raw === "\b" && key.name === "backspace";
    return sharesByteWithCtrlH && this.deps.editsDraft?.() !== true ? { ...key, name: "h" } : key;
  }

  private routeKey(event: KeyEvent): void {
    const key = this.resolveWindowsBackspace(event);
    this.deps.onKeyboardInput?.();
    const chord = chordFromKey(key);
    const context = this.deps.focus.activeContext();

    const contextFree = resolveContextFreeAction(this.deps.router, chord);
    if (contextFree) {
      this.deps.onAction(contextFree, chord, key);
      return;
    }

    if (BLOCKING_CONTEXTS.has(context)) {
      if (chord === "ctrl+c") {
        this.deps.ladder.interrupt();
        return;
      }
      if (chord === "escape") {
        if (this.deps.onOverlayEscape?.()) {
          this.deps.ladder.disarmEscape();
          return;
        }
        this.deps.ladder.escape(this.deps.dismissBlockingPrompt());
        return;
      }
      this.deps.onPanelKey(key, chord, context);
      return;
    }

    if ((context === "transcript-search" || context === "transcript") && this.deps.onSearchKey?.(key, chord)) {
      if (chord === "escape") this.deps.ladder.disarmEscape();
      return;
    }

    if (OVERLAY_CONTEXTS.has(context)) {
      const escapeSlash = key.raw === "\x1b/" && (context === "pager" || context === "picker") &&
        !this.deps.focus.inputCaptured && !this.deps.router.resolve(chord, context);
      if ((chord === "escape" || escapeSlash) && this.deps.onOverlayEscape?.()) {
        this.deps.ladder.disarmEscape();
        return;
      }
      if (chord === "ctrl+c" || chord === "escape" || escapeSlash) {
        this.deps.ladder.disarmEscape();
        this.deps.closeOverlay();
        if (escapeSlash && !this.deps.focus.hasOverlay() && this.deps.acceptsText()) this.deps.onText("/");
        return;
      }
      this.dispatchOrPanel(key, chord, context);
      return;
    }

    const contextEditing = this.deps.contextLimitEditing?.() === true;
    if (contextEditing) {
      if (chord === "ctrl+c") {
        this.deps.ladder.interrupt();
        return;
      }
      this.deps.onContextLimitKey?.(key, chord);
      return;
    }

    if (chord === "ctrl+l") {
      this.deps.onContextLimitStart?.();
      return;
    }

    if ((chord === "ctrl+z" || chord === "alt+q") && this.deps.onQueueToggle) {
      this.deps.onQueueToggle();
      return;
    }

    if (chord === "escape" && context === "transcript" && !this.deps.hasSelection()) {
      this.deps.ladder.escape(false);
      return;
    }

    if (chord === "escape" && context === "composer" && this.deps.dismissCompletion?.()) {
      this.deps.ladder.disarmEscape();
      return;
    }

    if (context === "composer" && chord === "tab") {
      this.deps.onPanelKey(key, chord, context);
      return;
    }
    if (context === "composer") {
      const composerChords = new Set([
        "alt+backspace",
        "meta+backspace",
        "ctrl+backspace",
        "super+backspace",
        "alt+delete",
        "meta+delete",
        "ctrl+delete",
        "super+delete",
        "ctrl+u",
        "meta+u",
        "ctrl+k",
        "alt+enter",
        "ctrl+enter",
        "meta+enter",
        "super+enter",
        "ctrl+n",
      ]);
      if (composerChords.has(chord) || chord.endsWith("+backspace") || chord.endsWith("+delete")) {
        this.deps.onPanelKey(key, chord, context);
        return;
      }
    }
    if (
      context === "composer" &&
      (chord === "pageup" || chord === "pagedown" || chord === "ctrl+u" || chord === "ctrl+d")
    ) {
      const action = this.deps.router.resolve(chord, "transcript");
      if (action) {
        this.deps.onAction(action, chord, key);
        return;
      }
    }

    this.dispatchOrPanel(key, chord, context);
  }

  private dispatchOrPanel(key: KeyEvent, chord: string, context: ActionContext): void {
    const action = this.deps.router.resolve(chord, context);
    if (action === "app.interrupt") {
      this.deps.ladder.interrupt();
      return;
    }
    if (action === "app.cancel") {
      this.deps.ladder.escape(this.deps.dismissBlockingPrompt());
      return;
    }
    if (action) {
      this.deps.onAction(action, chord, key);
      return;
    }
    if (
      key.text.length > 0 &&
      !OVERLAY_CONTEXTS.has(context) &&
      this.deps.acceptsText()
    ) {
      this.deps.onText(key.text);
      return;
    }
    this.deps.onPanelKey(key, chord, context);
  }
}

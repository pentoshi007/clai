export type StickyPhase = "hidden" | "shown" | "fading";

export const STICKY_IDLE_MS = 1500;
export const STICKY_FADE_MS = 300;

export interface StickyVisibility {
  /** The reader moved the transcript: show now and restart the idle countdown. */
  poke(): void;
  /** While held (pointer over the pinned row) the countdown pauses. */
  hold(held: boolean): void;
  readonly phase: StickyPhase;
  dispose(): void;
}

/**
 * Shows the sticky prompt only while the transcript is moving. After
 * `idleMs` without movement it enters a short dimmed `fading` phase, then
 * hides. One timer at a time; `onChange` fires only when the phase changes,
 * so a burst of scroll events costs no re-renders.
 */
export function createStickyVisibility(
  onChange: (phase: StickyPhase) => void,
  idleMs = STICKY_IDLE_MS,
  fadeMs = STICKY_FADE_MS,
): StickyVisibility {
  let phase: StickyPhase = "hidden";
  let held = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const set = (next: StickyPhase): void => {
    if (next === phase) return;
    phase = next;
    onChange(next);
  };
  const clear = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const schedule = (): void => {
    clear();
    if (held) return;
    timer = setTimeout(() => {
      set("fading");
      timer = setTimeout(() => {
        timer = undefined;
        set("hidden");
      }, fadeMs);
      timer.unref?.();
    }, idleMs);
    timer.unref?.();
  };
  return {
    poke() {
      set("shown");
      schedule();
    },
    hold(next) {
      if (held === next) return;
      held = next;
      if (held) {
        clear();
        if (phase === "fading") set("shown");
      } else if (phase !== "hidden") {
        schedule();
      }
    },
    get phase() {
      return phase;
    },
    dispose: clear,
  };
}

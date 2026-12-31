
import type { ActionContext, ActionId } from "./action-id.js";
import {
  defaultKeymap,
  normalizeChord,
  validateKeymap,
  type KeyBinding,
} from "./keymap.js";

const TRAPPING_CONTEXTS: ReadonlySet<ActionContext> = new Set([
  "picker",
  "modal",
  "secret",
  "transcript-search",
  "pager",
  "jobs",
]);

export function actionAvailable(action: ActionId, identity: import("../../identity.js").Identity, child: boolean): boolean {
  if (identity !== "hacker") return true;
  if (action === "app.cycle-mode") return false;
  return !child || (action !== "app.toggle-plan" && !action.startsWith("plan."));
}

export class ActionRouter {
  private enabled: (action: ActionId) => boolean = () => true;
  private readonly byContext = new Map<
    ActionContext,
    Map<string, ActionId>
  >();

  constructor(bindings: readonly KeyBinding[] = defaultKeymap) {
    const conflicts = validateKeymap(bindings);
    if (conflicts.length > 0) {
      const detail = conflicts
        .map((c) => `${c.context}:${c.chord} -> [${c.actions.join(", ")}]`)
        .join("; ");
      throw new Error(`keymap has conflicting bindings: ${detail}`);
    }
    for (const b of bindings) {
      const map = this.byContext.get(b.context) ?? new Map<string, ActionId>();
      map.set(b.chord, b.action);
      this.byContext.set(b.context, map);
    }
  }

  filterActions(enabled: (action: ActionId) => boolean): void {
    this.enabled = enabled;
  }

  resolve(chord: string, context: ActionContext): ActionId | undefined {
    const normalized = normalizeChord(chord);
    const local = this.byContext.get(context)?.get(normalized);
    const global = TRAPPING_CONTEXTS.has(context) ? undefined : this.byContext.get("global")?.get(normalized);
    const action = local ?? global;
    return action && this.enabled(action) ? action : undefined;
  }

  chordsFor(action: ActionId): string[] {
    if (!this.enabled(action)) return [];
    const chords: string[] = [];
    for (const map of this.byContext.values()) {
      for (const [chord, boundAction] of map) {
        if (boundAction === action) chords.push(chord);
      }
    }
    return chords;
  }
}

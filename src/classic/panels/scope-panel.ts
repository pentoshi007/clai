import { draftAfterDeletion } from "../../ui-core/input/draft-deletion.js";
import { assertDistinctScopeRules, normalizeScopeRules } from "../../store/scope-targets.js";
import type { ScopeEditorRequest } from "../../ui-core/controllers/overlay-controller.js";
import type { InkTheme } from "../render/ink-theme.js";
import { listRow } from "./list-rows.js";
import { listWindow, windowCounter } from "./list-window.js";
import { panelBodyHeight, panelBodyWidth, type PanelFrameInput } from "./panel-frame.js";
import { handled, unhandled, type PanelKeyResult } from "./panel-effect.js";
import { isPrintable } from "./picker-panel.js";

type ScopeList = "targets" | "excludedTargets";

export interface ScopePanelState {
  readonly targets: readonly string[];
  readonly excludedTargets: readonly string[];
  readonly list: ScopeList;
  readonly cursor: number;
  readonly editing: boolean;
  readonly draft: string;
  readonly top: number;
  readonly error?: string | undefined;
}

export function scopeInitialState(request: ScopeEditorRequest): ScopePanelState {
  return {
    targets: [...request.initialTargets],
    excludedTargets: [...(request.initialExcludedTargets ?? [])],
    list: "targets",
    cursor: 0,
    editing: false,
    draft: "",
    top: 0,
  };
}

export function scopeRowCount(state: ScopePanelState): number {
  return state[state.list].length + 1;
}

export interface ScopeKeyInput {
  readonly state: ScopePanelState;
  readonly chord: string;
  readonly text?: string | undefined;
  readonly rows: number;
}

function finishDraft(state: ScopePanelState): ScopePanelState {
  const targets = [...state[state.list]];
  try {
    const [value] = normalizeScopeRules([state.draft]);
    if (value) targets[state.cursor] = value;
    return { ...state, [state.list]: targets, editing: false, draft: "", error: undefined };
  } catch {
    return { ...state, error: "Invalid host, wildcard or CIDR" };
  }
}

function saveScope(state: ScopePanelState): PanelKeyResult<ScopePanelState> {
  if (state.editing) return handled(state);
  try {
    assertDistinctScopeRules(state.targets, state.excludedTargets);
  } catch (error) {
    return handled({ ...state, error: error instanceof Error ? error.message : String(error) });
  }
  return handled(state, { kind: "scope", targets: {
    authorizedTargets: [...state.targets], excludedTargets: [...state.excludedTargets],
  } });
}

function switchList(state: ScopePanelState): ScopePanelState {
  const list = state.list === "targets" ? "excludedTargets" : "targets";
  return { ...state, list, cursor: 0, top: 0 };
}

function editKey({ state, chord, text }: ScopeKeyInput): PanelKeyResult<ScopePanelState> {
  if (chord === "enter") return handled(finishDraft(state));
  if (chord === "tab" || chord === "shift+tab") {
    const updated = finishDraft(state);
    return handled(updated.error ? updated : switchList(updated));
  }
  if (chord === "ctrl+s") return saveScope(finishDraft(state));
  if (chord === "escape") return handled({ ...state, editing: false, draft: "", error: undefined });
  const shortened = draftAfterDeletion(state.draft, chord);
  if (shortened !== undefined) return handled({ ...state, draft: shortened, error: undefined });
  if (isPrintable(chord, text)) return handled({ ...state, draft: state.draft + (text ?? ""), error: undefined });
  return handled(state);
}

function moveRow(state: ScopePanelState, direction: number, rows: number): ScopePanelState {
  const count = scopeRowCount(state);
  const cursor = (state.cursor + direction + count) % count;
  const window = listWindow({ count, active: cursor, height: Math.max(1, panelBodyHeight(rows)), previousTop: state.top });
  return { ...state, cursor, top: window.top };
}

export function scopeKey(input: ScopeKeyInput): PanelKeyResult<ScopePanelState> {
  const { state, chord, rows } = input;
  if (state.editing) return editKey(input);
  if (["tab", "shift+tab"].includes(chord)) return handled(switchList(state));
  const targets = state[state.list];
  switch (chord) {
    case "up": return handled(moveRow(state, -1, rows));
    case "down": return handled(moveRow(state, 1, rows));
    case "enter": return handled({ ...state, editing: true, draft: targets[state.cursor] ?? "" });
    case "ctrl+d": {
      const remaining = targets.filter((_, index) => index !== state.cursor);
      return handled({ ...state, [state.list]: remaining, cursor: Math.min(state.cursor, remaining.length), error: undefined });
    }
    case "ctrl+r": return handled({ ...state, [state.list]: [], cursor: 0, top: 0, error: undefined });
    case "ctrl+s": return saveScope(state);
    case "escape": return handled(state, { kind: "scope", targets: undefined });
    default: return unhandled(state);
  }
}

export interface ScopeViewInput {
  readonly ink: InkTheme;
  readonly columns: number;
  readonly rows: number;
  readonly state: ScopePanelState;
}

function listLabel(state: ScopePanelState): string {
  const included = `In scope (${state.targets.length})`;
  const excluded = `Excluded (${state.excludedTargets.length})`;
  return state.list === "targets" ? `[${included}] ${excluded}` : `${included} [${excluded}]`;
}

export function scopeView({ ink, state, columns, rows }: ScopeViewInput): PanelFrameInput {
  const targets = state[state.list];
  const width = panelBodyWidth(columns);
  const count = scopeRowCount(state);
  const window = listWindow({ count, active: state.cursor, height: Math.max(1, panelBodyHeight(rows)), previousTop: state.top });
  const body: string[] = [];
  for (let index = window.top; index < Math.min(count, window.top + window.height); index += 1) {
    const active = index === state.cursor;
    const editing = active && state.editing;
    const addRow = index === targets.length;
    const label = editing ? state.draft : targets[index] ?? "+ add target";
    body.push(listRow({
      ink, width, columns, active,
      label: `${index + 1}  ${label}`,
      labelToken: addRow && !editing ? "muted" : "foreground",
      trailing: addRow ? undefined : ink.fg("muted", ink.glyphs.remove),
    }));
  }
  const empty = !state.targets.length && !state.excludedTargets.length;
  const status = state.error
    ? ink.style(state.error, { fg: "foreground", bg: "failedBg" })
    : empty ? "Save empty to disable" : "Exclusions win";
  return {
    ink, columns, rows, body,
    title: "Engagement scope",
    borderColor: "inputBorder",
    titlePlate: "inputBorder",
    metaColor: "muted",
    tags: [listLabel(state)],
    status,
    ...(state.error ? {} : { statusColor: "muted" as const }),
    counter: windowCounter(state.cursor, count),
    hints: [`${ink.glyphs.scrollUp}${ink.glyphs.scrollDown}`, `${ink.glyphs.enter} edit`, "Tab lists", "ctrl+D remove", "ctrl+S save", "ctrl+R clear list", "esc"],
  };
}

import { draftAfterDeletion } from "../../ui-core/input/draft-deletion.js";
import type { ArtifactPagerSource } from "../../ui-core/rendering/artifact-pager-source.js";
import { contextChipLabel, parseContextLimitInput } from "../../ui-core/rendering/context-limit.js";
import { contextLimitEditorLabel, paintContextChip } from "../chrome/context-limit-editor.js";
import type { InkTheme } from "../render/ink-theme.js";
import { handled, type PanelKeyResult } from "./panel-effect.js";
import { panelStatusColumns } from "./panel-frame.js";
import { isPrintable } from "./picker-panel.js";

export interface PagerContextEditState {
  readonly contextEditing?: boolean | undefined;
  readonly contextDraft?: string | undefined;
}

const CONTEXT_LIMIT_CHARS = /^[0-9.,kKmM]+$/;

export function pagerContextOpen<S extends PagerContextEditState>(state: S, limit: number): S {
  return { ...state, contextEditing: true, contextDraft: String(limit) };
}

export function pagerContextPaste<S extends PagerContextEditState>(state: S, text: string): S {
  if (!state.contextEditing) return state;
  const accepted = [...text].filter((char) => CONTEXT_LIMIT_CHARS.test(char)).join("");
  return accepted === "" ? state : { ...state, contextDraft: `${state.contextDraft ?? ""}${accepted}` };
}

export function pagerContextKey<S extends PagerContextEditState>(
  state: S,
  chord: string,
  text: string | undefined,
): PanelKeyResult<S> {
  const draft = state.contextDraft ?? "";
  const closed: S = { ...state, contextEditing: false, contextDraft: "" };
  if (chord === "escape") return handled(closed);
  if (chord === "enter") {
    const limit = parseContextLimitInput(draft);
    return limit === null ? handled(state) : handled(closed, { kind: "pager-context-limit", limit });
  }
  const shortened = draftAfterDeletion(draft, chord);
  if (shortened !== undefined) return handled({ ...state, contextDraft: shortened });
  if (isPrintable(chord, text) && CONTEXT_LIMIT_CHARS.test(text ?? "")) return handled({ ...state, contextDraft: `${draft}${text}` });
  return handled(state);
}

export function pagerContextEditorHint(ink: InkTheme, state: PagerContextEditState, columns: number): string {
  return contextLimitEditorLabel(ink, { editing: true, draft: state.contextDraft ?? "" }, Math.max(1, columns - 6));
}

export function pagerContextChip(source: ArtifactPagerSource | undefined): string | undefined {
  const usage = source?.contextLimit?.usage();
  return usage ? contextChipLabel(usage.tokens, usage.limit) : undefined;
}

export function pagerContextStatus(ink: InkTheme, chip: string): string {
  return paintContextChip(ink, chip);
}

export function pagerContextChipColumns(
  ink: InkTheme,
  columns: number,
  rows: number,
  source: ArtifactPagerSource | undefined,
): { readonly left: number; readonly width: number } | undefined {
  const chip = pagerContextChip(source);
  return chip ? panelStatusColumns(columns, rows, paintContextChip(ink, chip)) : undefined;
}

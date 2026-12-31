import { promptTitle } from "../../ui-core/rendering/prompt-title.js";
import { deletionUnit } from "../../ui-core/input/draft-deletion.js";
import { SecretBuffer } from "../../ui-core/composer/secret-buffer.js";
import type { SecretRequestView } from "../../ui-core/controllers/overlay-controller.js";
import { sealStyle } from "../render/ansi-text.js";
import type { InkTheme } from "../render/ink-theme.js";
import { layoutWidth, stripAnsi } from "../render/measure.js";
import { wrapWithPrefixes } from "../render/wrap.js";
import { panelBodyHeight, panelBodyWidth, type PanelFrameInput } from "./panel-frame.js";
import { handled, type PanelKeyResult } from "./panel-effect.js";
import type { LineRange } from "./panel-selection.js";
import { isPrintable } from "./picker-panel.js";

export interface SecretPanelState {
  readonly buffer: SecretBuffer;
  readonly cursor: number;
}

export function secretInitialState(initialValue = ""): SecretPanelState {
  const buffer = new SecretBuffer();
  const cursor = buffer.insert(sanitizeSecretInput(initialValue), 0);
  return { buffer, cursor };
}

export function sanitizeSecretInput(text: string): string {
  return stripAnsi(text).replace(/[\r\n\t]+/g, "");
}

export interface SecretKeyInput {
  readonly state: SecretPanelState;
  readonly chord: string;
  readonly canReview?: boolean | undefined;
  readonly actions?: SecretRequestView["actions"];
  readonly text?: string | undefined;
}

export function secretKey(input: SecretKeyInput): PanelKeyResult<SecretPanelState> {
  const { state, chord } = input;
  const action = input.actions?.find((candidate) => candidate.chord === chord);
  if (action) return handled(state, { kind: "secret-action", action });
  if (chord === "ctrl+o" && input.canReview) {
    return handled(state, { kind: "view-operation" });
  }
  if (chord === "enter") {
    return handled(state, { kind: "secret", value: state.buffer.reveal() });
  }
  if (chord === "escape") {
    state.buffer.clear();
    return handled({ ...state, cursor: 0 }, { kind: "secret", value: undefined });
  }
  const unit = deletionUnit(chord);
  if (unit) {
    return handled({ ...state, cursor: state.buffer.deleteBefore(state.cursor, unit) });
  }
  if (chord === "delete") {
    return handled({ ...state, cursor: state.buffer.deleteForward(state.cursor) });
  }
  if (chord === "left") {
    return handled({ ...state, cursor: Math.max(0, state.cursor - 1) });
  }
  if (chord === "right") {
    return handled({ ...state, cursor: Math.min(state.buffer.length, state.cursor + 1) });
  }
  if (chord === "home") {
    return handled({ ...state, cursor: 0 });
  }
  if (chord === "end") {
    return handled({ ...state, cursor: state.buffer.length });
  }
  if (isPrintable(chord, input.text)) {
    const clean = sanitizeSecretInput(input.text ?? "");
    if (clean.length === 0) return handled(state);
    return handled({ ...state, cursor: state.buffer.insert(clean, state.cursor) });
  }
  return handled(state);
}

export function secretPaste(state: SecretPanelState, text: string): SecretPanelState {
  const clean = sanitizeSecretInput(text);
  if (clean.length === 0) return state;
  return { ...state, cursor: state.buffer.insert(clean, state.cursor) };
}

export interface SecretViewInput {
  readonly ink: InkTheme;
  readonly columns: number;
  readonly rows: number;
  readonly request: SecretRequestView;
  readonly state: SecretPanelState;
}

function secretPrompt(request: SecretRequestView, columns: number): readonly string[] {
  return wrapWithPrefixes(request.prompt.replace(/\r/g, "").trim(), { width: panelBodyWidth(columns) });
}

export function secretRowsWanted(request: SecretRequestView, columns: number): number {
  return secretPrompt(request, columns).length + 3;
}

export interface CaretWindow {
  readonly start: number;
  readonly end: number;
}

export function caretWindow(length: number, cursor: number, width: number): CaretWindow {
  const budget = Math.max(1, width);
  if (length <= budget) return { start: 0, end: length };
  const clamped = Math.min(Math.max(0, cursor), length);
  const start = Math.min(Math.max(0, clamped - budget + 1), length - budget);
  return { start, end: start + budget };
}

interface SecretField {
  readonly text: string;
  readonly decorations: readonly Omit<LineRange, "line">[];
}

function secretField(input: SecretViewInput): SecretField {
  const { ink, state } = input;
  const width = panelBodyWidth(input.columns);
  const value =
    input.request.reveal === true ? state.buffer.reveal() : state.buffer.masked();
  const cursor = Math.min(state.cursor, value.length);
  const inner = Math.max(1, width - 3);
  const ellipsis = ink.glyphs.ellipsis;
  const mark = value.length > inner ? layoutWidth(ellipsis) : 0;
  const win = caretWindow(value.length, cursor, Math.max(1, inner - 2 * mark));
  const lead = win.start > 0 ? ellipsis : "";
  const tail = win.end < value.length ? ellipsis : "";
  const before = value.slice(win.start, cursor);
  const after = value.slice(cursor, win.end);
  const prefix = `${ink.glyphs.promptMark} `;
  const caret = ink.glyphs.caret;
  const caretStart = prefix.length + lead.length + before.length;
  return {
    text: sealStyle(
      `${ink.style(ink.glyphs.promptMark, { fg: "secretAccent", bold: true })} ${ink.fg("foreground", `${lead}${before}`)}${ink.style(caret, { fg: "secretAccent", bold: true })}${ink.fg("foreground", `${after}${tail}`)}`,
    ),
    decorations: [
      { start: 0, end: prefix.length },
      { start: caretStart, end: caretStart + caret.length },
    ],
  };
}

function secretContent(input: SecretViewInput): Pick<PanelFrameInput, "body" | "decorations"> {
  const available = Math.max(0, panelBodyHeight(input.rows) - 1);
  const prompt = secretPrompt(input.request, input.columns).slice(0, available);
  const field = secretField(input);
  return {
    body: [...prompt.map((line) => input.ink.fg("foreground", line)), field.text],
    decorations: field.decorations.map((decoration) => ({ line: prompt.length, ...decoration })),
  };
}

export function secretView(input: SecretViewInput): PanelFrameInput {
  const { ink } = input;
  return {
    ink,
    columns: input.columns,
    rows: input.rows,
    title: `${ink.glyphs.lock} ${promptTitle(input.request, input.request.title)}`,
    borderColor: "secretAccent",
    titlePlate: "secretAccent",
    hintColor: "cyan",
    hints: [
      `${ink.glyphs.enter} submit`,
      ...(input.request.review ? ["ctrl+O view operation"] : []),
      ...(input.request.actions ?? []).map((action) => action.hint),
      "esc cancel",
    ],
    ...secretContent(input),
    source: input.request.prompt,
  };
}

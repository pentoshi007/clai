import { draftAfterDeletion } from "../input/draft-deletion.js";
import type { QuestionAnswer, QuestionRequest, UserQuestion } from "../../app/ports/question-port.js";
import { sanitizeDisplayText } from "../rendering/sanitize-display.js";

export interface QuestionFlowState {
  readonly index: number;
  readonly cursor: number;
  readonly selected: readonly (readonly number[])[];
  readonly inputs: readonly (readonly string[])[];
  readonly custom: readonly string[];
  readonly editing: boolean;
  readonly draft: string;
}

export type QuestionFlowOutcome =
  | { readonly kind: "continue"; readonly state: QuestionFlowState }
  | { readonly kind: "submit"; readonly answers: readonly QuestionAnswer[] }
  | { readonly kind: "cancel" };

export function questionFlowInitialState(request: QuestionRequest): QuestionFlowState {
  return {
    index: 0,
    cursor: 0,
    selected: request.questions.map(() => []),
    inputs: request.questions.map(({ options }) => options.map(() => "")),
    custom: request.questions.map(() => ""),
    editing: false,
    draft: "",
  };
}

export function currentQuestion(request: QuestionRequest, state: QuestionFlowState): UserQuestion {
  return request.questions[state.index]!;
}

export function customRowIndex(question: UserQuestion): number {
  return question.options.length;
}

export function questionRowCount(question: UserQuestion): number {
  return question.options.length + (question.choicesOnly ? 0 : 1);
}

export function questionCancelHint(question: UserQuestion): string {
  return question.choicesOnly ? "esc cancel" : "esc skip";
}

export function isQuestionAnswered(state: QuestionFlowState, index: number): boolean {
  return state.selected[index]!.length > 0 || state.custom[index] !== "";
}

export function questionFlowAnswers(request: QuestionRequest, state: QuestionFlowState): QuestionAnswer[] {
  return request.questions.map((question, index) => {
    const chosen = state.selected[index]!;
    const selected = chosen.map((option) => question.options[option]!.label);
    const inputs = chosen.filter((option) => question.options[option]!.requiresInput).map((option) => ({
      label: question.options[option]!.label, value: state.inputs[index]![option]!,
    }));
    const custom = state.custom[index];
    return { selected, ...(inputs.length ? { inputs } : {}), ...(custom ? { custom } : {}) };
  });
}

export function isPrintableInput(chord: string, text: string | undefined): text is string {
  if (!text || /(?:^|\+)(?:ctrl|alt|meta|super|hyper)(?:\+|$)/.test(chord)) return false;
  return !/[\x00-\x1f\x7f-\x9f]/.test(text);
}

const stay = (state: QuestionFlowState): QuestionFlowOutcome => ({ kind: "continue", state });

const replaceAt = <T>(list: readonly T[], index: number, value: T): T[] =>
  list.map((entry, position) => (position === index ? value : entry));

function moveTo(request: QuestionRequest, state: QuestionFlowState, index: number): QuestionFlowOutcome {
  const fallback = state.custom[index] ? customRowIndex(request.questions[index]!) : 0;
  const cursor = state.selected[index]![0] ?? fallback;
  return stay({ ...state, index, cursor, editing: false, draft: "" });
}

const advance = (request: QuestionRequest, state: QuestionFlowState): QuestionFlowOutcome =>
  state.index + 1 >= request.questions.length
    ? { kind: "submit", answers: questionFlowAnswers(request, state) }
    : moveTo(request, state, state.index + 1);

function startEditing(question: UserQuestion, state: QuestionFlowState, cursor: number): QuestionFlowState {
  const draft = cursor === customRowIndex(question) ? state.custom[state.index]! : state.inputs[state.index]![cursor]!;
  return { ...state, cursor, editing: true, draft };
}

function choose(request: QuestionRequest, state: QuestionFlowState, option: number): QuestionFlowOutcome {
  const current = state.selected[state.index]!;
  if (currentQuestion(request, state).multiSelect) {
    const chosen = current.includes(option) ? current.filter((entry) => entry !== option) : [...current, option].sort((a, b) => a - b);
    return stay({ ...state, cursor: option, selected: replaceAt(state.selected, state.index, chosen) });
  }
  return advance(request, {
    ...state, selected: replaceAt(state.selected, state.index, [option]), custom: replaceAt(state.custom, state.index, ""),
  });
}

export function questionFlowPick(request: QuestionRequest, state: QuestionFlowState, option: number): QuestionFlowOutcome {
  const question = currentQuestion(request, state);
  const deselecting = question.multiSelect && state.selected[state.index]!.includes(option);
  if (option === customRowIndex(question) || (question.options[option]!.requiresInput && !deselecting)) {
    return stay(startEditing(question, state, option));
  }
  return choose(request, state, option);
}

function saveDraft(request: QuestionRequest, state: QuestionFlowState): QuestionFlowOutcome {
  const question = currentQuestion(request, state);
  const closed = { ...state, editing: false, draft: "" };
  const value = state.draft.trim();
  if (state.cursor !== customRowIndex(question)) {
    if (!value) return stay(state);
    const values = replaceAt(state.inputs[state.index]!, state.cursor, state.draft);
    const saved = { ...closed, inputs: replaceAt(state.inputs, state.index, values) };
    if (question.multiSelect && state.selected[state.index]!.includes(state.cursor)) return stay(saved);
    return choose(request, saved, state.cursor);
  }
  const custom = replaceAt(state.custom, state.index, value);
  if (!value) return stay({ ...closed, custom });
  const selected = question.multiSelect ? state.selected : replaceAt(state.selected, state.index, []);
  return advance(request, { ...closed, selected, custom });
}

function editKey(request: QuestionRequest, state: QuestionFlowState, chord: string, text?: string): QuestionFlowOutcome {
  if (chord === "enter") return saveDraft(request, state);
  if (chord === "escape") return stay({ ...state, editing: false, draft: "" });
  const shortened = draftAfterDeletion(state.draft, chord);
  if (shortened !== undefined) return stay({ ...state, draft: shortened });
  return isPrintableInput(chord, text) ? stay({ ...state, draft: state.draft + text }) : stay(state);
}

export function questionFlowPaste(request: QuestionRequest, state: QuestionFlowState, text: string): QuestionFlowState {
  const question = currentQuestion(request, state);
  if (question.choicesOnly && !state.editing && !question.options[state.cursor]?.requiresInput) return state;
  const clean = sanitizeDisplayText(text.replace(/\r\n?/g, "\n"));
  if (!clean) return state;
  const cursor = question.options[state.cursor]?.requiresInput ? state.cursor : customRowIndex(question);
  const editor = state.editing ? state : startEditing(question, state, cursor);
  const value = editor.cursor === customRowIndex(question) ? clean.replace(/[\n\t]+/g, " ") : clean;
  return { ...editor, draft: editor.draft + value };
}

function listAction(request: QuestionRequest, state: QuestionFlowState, chord: string): QuestionFlowOutcome | undefined {
  const question = currentQuestion(request, state);
  const custom = customRowIndex(question);
  if (/^[1-9]$/.test(chord)) {
    const option = Number(chord) - 1;
    return option < questionRowCount(question) ? questionFlowPick(request, state, option) : stay(state);
  }
  if (chord === "space") return questionFlowPick(request, state, state.cursor);
  if (chord !== "enter") return undefined;
  if (!question.multiSelect || state.cursor === custom) return questionFlowPick(request, state, state.cursor);
  if (isQuestionAnswered(state, state.index)) return advance(request, state);
  if (question.options[state.cursor]!.requiresInput) return stay(startEditing(question, state, state.cursor));
  return advance(request, { ...state, selected: replaceAt(state.selected, state.index, [state.cursor]) });
}

export function questionFlowKey(request: QuestionRequest, state: QuestionFlowState, chord: string, text?: string): QuestionFlowOutcome | undefined {
  if (state.editing) return editKey(request, state, chord, text);
  if (chord === "escape") return { kind: "cancel" };
  if (chord === "up" || chord === "down") {
    const rows = questionRowCount(currentQuestion(request, state));
    const cursor = (state.cursor + (chord === "up" ? -1 : 1) + rows) % rows;
    return stay({ ...state, cursor });
  }
  if (chord === "left" || chord === "shift+tab") return state.index > 0 ? moveTo(request, state, state.index - 1) : stay(state);
  if (chord === "right" || chord === "tab") return isQuestionAnswered(state, state.index) ? advance(request, state) : stay(state);
  return listAction(request, state, chord);
}

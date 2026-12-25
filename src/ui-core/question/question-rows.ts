import { fitOneLine } from "../rendering/pager-chrome.js";
import { middleClipText } from "../rendering/text-width.js";
import type { UserQuestion } from "../../app/ports/question-port.js";
import { questionOptionLines, type QuestionOptionLine } from "./option-layout.js";
import type { QuestionFlowState } from "./question-flow.js";

export interface QuestionRow {
  readonly index: number;
  readonly lines: readonly QuestionOptionLine[];
  readonly muted?: boolean;
}

type RowGlyphs = { readonly caret: string; readonly ellipsis: string; readonly taskDone: string };

function editingRow(question: UserQuestion, state: QuestionFlowState, width: number, glyphs: RowGlyphs): QuestionRow {
  const option = question.options[state.cursor];
  const secret = option?.requiresInput === "secret";
  const notice = secret ? "Save to /creds; share ID only" : "Type or paste; sent to model";
  const preview = secret ? "*".repeat(Math.min(8, state.draft.length)) : state.draft.replace(/\n/g, " ↵ ").replace(/\t/g, "  ");
  const lines = [
    fitOneLine([option?.label ?? "Your answer"], width),
    ...questionOptionLines({ prefix: "", label: notice, width }).map((line) => line.label),
    `${middleClipText(preview, width - 1)}${glyphs.caret}`,
  ];
  return { index: state.cursor, lines: lines.map((label) => ({ label, description: "" })) };
}

function optionPrefix(index: number, multi: boolean, selected: boolean): string {
  if (!multi) return `${index + 1}. `;
  return `${index + 1}. ${selected ? "[x]" : "[ ]"} `;
}

export function questionRows(question: UserQuestion, state: QuestionFlowState, width: number, glyphs: RowGlyphs): QuestionRow[] {
  if (state.editing) return [editingRow(question, state, width, glyphs)];
  const chosen = state.selected[state.index]!;
  const options = question.options.map((option, index) => {
    const selected = chosen.includes(index);
    const tick = selected && !question.multiSelect ? ` ${glyphs.taskDone}` : "";
    const input = option.requiresInput === "secret" ? " [masked]" : " [input]";
    const label = option.label + (option.requiresInput ? input : "") + tick;
    const prefix = optionPrefix(index, question.multiSelect, selected);
    return { index, lines: questionOptionLines({ prefix, label, description: option.description, width }) };
  });
  if (question.choicesOnly) return options;
  const custom = state.custom[state.index];
  const index = question.options.length;
  const label = custom || `Type your own answer${glyphs.ellipsis}`;
  return [...options, { index, lines: questionOptionLines({ prefix: `${index + 1}. `, label, width }), muted: !custom }];
}

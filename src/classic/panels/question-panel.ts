import { promptTitle } from "../../ui-core/rendering/prompt-title.js";
import type { QuestionRequest } from "../../app/ports/question-port.js";
import { currentQuestion, questionCancelHint, questionFlowKey, questionRowCount, type QuestionFlowState } from "../../ui-core/question/question-flow.js";
import { questionRows, type QuestionRow } from "../../ui-core/question/question-rows.js";
import { sealStyle } from "../render/ansi-text.js";
import { ASCII_GLYPHS, type Glyphs } from "../render/glyphs.js";
import type { InkTheme } from "../render/ink-theme.js";
import { wrapWithPrefixes } from "../render/wrap.js";
import { panelBodyHeight, panelBodyWidth, type PanelFrameInput } from "./panel-frame.js";
import { handled, unhandled, type PanelKeyResult } from "./panel-effect.js";

export type QuestionPanelState = QuestionFlowState;

export interface QuestionKeyInput {
  readonly request: QuestionRequest;
  readonly state: QuestionPanelState;
  readonly chord: string;
  readonly text?: string | undefined;
}

export function questionKey(input: QuestionKeyInput): PanelKeyResult<QuestionPanelState> {
  const outcome = questionFlowKey(input.request, input.state, input.chord, input.text);
  if (!outcome) return unhandled(input.state);
  if (outcome.kind === "continue") return handled(outcome.state);
  return handled(input.state, {
    kind: "questions",
    answers: outcome.kind === "submit" ? outcome.answers : undefined,
  });
}

export interface QuestionRowsInput {
  readonly columns: number;
  readonly request: QuestionRequest;
  readonly state: QuestionPanelState;
}

export interface QuestionViewInput extends QuestionRowsInput {
  readonly ink: InkTheme;
  readonly rows: number;
}

function layout(input: QuestionRowsInput, glyphs: Glyphs) {
  const question = currentQuestion(input.request, input.state);
  const width = panelBodyWidth(input.columns);
  const prompt = input.state.editing ? [] : [...wrapWithPrefixes(question.question, { width }), ""];
  const rows = questionRows(question, input.state, Math.max(1, width - 2), glyphs);
  return { width, prompt, rows };
}

function blockRows(ink: InkTheme, row: QuestionRow, active: boolean): string[] {
  return row.lines.map((line, index) => {
    const marker = active && index === 0 ? `${ink.glyphs.promptMark} ` : "  ";
    if (active) {
      return sealStyle(
        `${ink.style(marker, { fg: "accent", bold: true })}${ink.style(line.label, { fg: "accent", bold: true })}${ink.fg("muted", line.description)}`,
      );
    }
    return sealStyle(
      `${marker}${ink.style(line.label, { fg: row.muted ? "muted" : "foreground" })}${ink.fg("muted", line.description)}`,
    );
  });
}

function questionHints(input: QuestionViewInput): string[] {
  const { ink, request, state } = input;
  if (state.editing) return [`${ink.glyphs.enter} save`, "ctrl+U clear", "esc back"];
  const question = currentQuestion(request, state);
  const last = state.index + 1 >= request.questions.length;
  return [
    `${ink.glyphs.scrollUp}${ink.glyphs.scrollDown}`,
    `1-${questionRowCount(question)} pick`,
    ...(question.multiSelect ? ["space toggle"] : []),
    `${ink.glyphs.enter} ${last ? "submit" : "next"}`,
    ...(state.index > 0 ? ["← back"] : []),
    questionCancelHint(question),
  ];
}

export function questionRowsWanted(input: QuestionRowsInput): number {
  const { prompt, rows } = layout(input, ASCII_GLYPHS);
  return prompt.length + rows.reduce((total, row) => total + row.lines.length, 0) + 2;
}

export function questionView(input: QuestionViewInput): PanelFrameInput {
  const { ink, request, state } = input;
  const question = currentQuestion(request, state);
  const { prompt, rows } = layout(input, ink.glyphs);
  const body = [...prompt.map((line) => ink.style(line, { fg: "foreground", bold: true })),
    ...rows.flatMap((row) => blockRows(ink, row, row.index === state.cursor))];
  return {
    ink, columns: input.columns, rows: input.rows,
    title: `? ${promptTitle(request, question.header ?? "Question")}`,
    counter: request.questions.length > 1 ? `${state.index + 1}/${request.questions.length}` : undefined,
    borderColor: "accent", titlePlate: "accent", metaColor: "muted", hints: questionHints(input), body: body.slice(0, panelBodyHeight(input.rows)),
    source: question.question,
  };
}

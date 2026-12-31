/** @jsxImportSource @opentui/react */

import { promptTitle } from "../../../ui-core/rendering/prompt-title.js";
import { useRef, useState, type ReactNode } from "react";
import { useKeyboard, usePaste } from "@opentui/react";
import { TextAttributes, decodePasteBytes } from "@opentui/core";
import type { AppServices } from "../../../ui-core/bootstrap/composition-root.js";
import { colorHex, type Theme } from "../../../ui-core/rendering/theme.js";
import type { QuestionRequest } from "../../../app/ports/question-port.js";
import {
  currentQuestion, questionCancelHint, questionFlowInitialState, questionFlowKey, questionFlowPaste, questionRowCount,
  questionFlowPick, type QuestionFlowOutcome, type QuestionFlowState,
} from "../../../ui-core/question/question-flow.js";
import { questionRows, type QuestionRow } from "../../../ui-core/question/question-rows.js";
import { wrapConfirmationText } from "../../../ui-core/rendering/confirmation-preview.js";
import { fitOneLine } from "../../../ui-core/rendering/pager-chrome.js";
import { chordFromKeyEvent, isKeyEventRelease } from "../../input/chord-from-opentui-key.js";

export interface QuestionModalProps {
  readonly services: AppServices;
  readonly theme: Theme;
  readonly request: QuestionRequest;
  readonly width: number;
  readonly docked?: boolean | undefined;
}

function hintLine(request: QuestionRequest, state: QuestionFlowState, width: number): string {
  if (state.editing) return fitOneLine(["enter save  ·  ctrl+U clear  ·  esc back", "enter · esc"], width);
  const question = currentQuestion(request, state);
  const last = state.index + 1 >= request.questions.length;
  const parts = ["↑↓ move", `1-${questionRowCount(question)} pick`, ...(question.multiSelect ? ["space toggle"] : []),
    `enter ${last ? "submit" : "next"}`, ...(state.index > 0 ? ["← back"] : []), questionCancelHint(question)];
  return fitOneLine([parts.join("  ·  "), parts.join(" · "), "enter · esc"], width);
}

function useQuestionFlow({ request, services }: QuestionModalProps) {
  const [state, setState] = useState(() => questionFlowInitialState(request));
  const stateRef = useRef(state);
  function update(next: QuestionFlowState): void {
    stateRef.current = next;
    setState(next);
  }
  function apply(outcome: QuestionFlowOutcome): void {
    if (outcome.kind === "continue") update(outcome.state);
    else services.overlay.answerQuestions(outcome.kind === "submit" ? outcome.answers : undefined, request);
  }
  useKeyboard((key) => {
    if (isKeyEventRelease(key) || key.defaultPrevented) return;
    const outcome = questionFlowKey(request, stateRef.current, chordFromKeyEvent(key), key.sequence);
    if (!outcome) return;
    key.preventDefault();
    apply(outcome);
  });
  usePaste((event) => {
    event.preventDefault();
    update(questionFlowPaste(request, stateRef.current, decodePasteBytes(event.bytes)));
  });
  function pick(index: number): void {
    if (!stateRef.current.editing) apply(questionFlowPick(request, stateRef.current, index));
  }
  return { state, pick };
}

function OptionRow({ row, theme, active, pick }: {
  row: QuestionRow; theme: Theme; active: boolean; pick: (index: number) => void;
}): ReactNode {
  const normal = row.muted ? theme.muted : theme.foreground;
  const attributes = active ? TextAttributes.BOLD : TextAttributes.NONE;
  return (
    <box style={{ flexDirection: "column", width: "100%", flexShrink: 0, overflow: "hidden" }} onMouseDown={() => pick(row.index)}>
      {row.lines.map((line, index) => (
        <box key={index} style={{ flexDirection: "row", width: "100%", height: 1, flexShrink: 0, overflow: "hidden" }}>
          <text content={active && index === 0 ? "› " : "  "} wrapMode="none" style={{ fg: theme.accent, height: 1, flexShrink: 0, attributes: TextAttributes.BOLD }} />
          <text content={line.label} wrapMode="none" style={{ fg: active ? theme.accent : normal, attributes, height: 1, flexShrink: 0 }} />
          <text content={line.description} wrapMode="none" style={{ fg: theme.muted, height: 1 }} />
        </box>
      ))}
    </box>
  );
}

const glyphs = { taskDone: "✓", ellipsis: "…", caret: "▏" };

export function QuestionModal(props: QuestionModalProps): ReactNode {
  const { theme, request } = props;
  const { state, pick } = useQuestionFlow(props);
  const question = currentQuestion(request, state);
  const width = props.docked ? props.width : Math.floor(props.width * 0.7);
  const contentWidth = Math.max(1, width - 4);
  const prompt = state.editing ? [] : wrapConfirmationText(question.question, contentWidth);
  const counter = request.questions.length > 1 ? ` ${state.index + 1}/${request.questions.length}` : "";
  const rows = questionRows(question, state, Math.max(1, contentWidth - 2), glyphs);
  return (
    <box id="question-modal" border borderStyle="rounded" style={{ flexDirection: "column", width, flexShrink: 0, overflow: "hidden",
      borderColor: theme.accent, backgroundColor: theme.statusBackground, paddingLeft: 1, paddingRight: 1 }}>
      <box style={{ flexDirection: "row", width: "100%", height: 1, flexShrink: 0, overflow: "hidden" }}>
        <text wrapMode="none" style={{ fg: colorHex(theme.background), bg: theme.accent, attributes: TextAttributes.BOLD, height: 1 }}>
          {` ${promptTitle(request, `${question.header ?? "Question"}${counter}`).toUpperCase()} `}
        </text>
      </box>
      {prompt.map((line, index) => (
        <text key={index} content={line} wrapMode="none" style={{ fg: theme.foreground, attributes: TextAttributes.BOLD, height: 1, flexShrink: 0 }} />
      ))}
      {rows.map((row) => <OptionRow key={row.index} row={row} theme={theme} active={state.cursor === row.index} pick={pick} />)}
      <text content={hintLine(request, state, contentWidth)} wrapMode="none" style={{ fg: theme.muted, attributes: TextAttributes.DIM, height: 1, flexShrink: 0 }} />
    </box>
  );
}

/** @jsxImportSource @opentui/react */

import { promptTitle } from "../../../ui-core/rendering/prompt-title.js";
import { useReducer, type ReactNode } from "react";
import { useKeyboard, usePaste } from "@opentui/react";
import {
  TextAttributes,
  decodePasteBytes,
} from "@opentui/core";
import { sanitizeDisplayText } from "../../../ui-core/rendering/sanitize-display.js";
import type { AppServices } from "../../../ui-core/bootstrap/composition-root.js";
import { colorHex, type Theme } from "../../../ui-core/rendering/theme.js";
import {
  chordFromKeyEvent,
  consumeCancellationKeyRepeat,
  isKeyEventRelease,
  type KeyEventLike,
} from "../../input/chord-from-opentui-key.js";
import type { SecretRequestView } from "../../../ui-core/controllers/overlay-controller.js";
import { SecretBuffer } from "../../../ui-core/composer/secret-buffer.js";
import { deletionUnit } from "../../../ui-core/input/draft-deletion.js";

export interface SecretDraft {
  readonly request: SecretRequestView;
  readonly buffer: SecretBuffer;
  cursor: number;
}

export interface SecretModalProps {
  readonly services: AppServices;
  readonly theme: Theme;
  readonly request: SecretRequestView;
  readonly draft: SecretDraft;
  readonly docked?: boolean | undefined;
}

const ACCENT = "#e0b000";

export function createSecretDraft(request: SecretRequestView): SecretDraft {
  const buffer = new SecretBuffer();
  buffer.insert(request.initialValue ?? "", 0);
  return { request, buffer, cursor: buffer.length };
}

function isPrintableSequence(seq: string): boolean {
  if (!seq) return false;
  for (let i = 0; i < seq.length; i += 1) {
    const code = seq.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

function printableKey(key: KeyEventLike): string {
  if (key.ctrl || key.meta || key.option || key.super) return "";
  const reportedSequence = key.sequence ?? "";
  if (isPrintableSequence(reportedSequence)) return reportedSequence;
  return key.name.length === 1 && isPrintableSequence(key.name) ? key.name : "";
}

function editDraft({ buffer, cursor }: SecretDraft, chord: string, key: KeyEventLike): number | undefined {
  const unit = deletionUnit(chord);
  if (unit) return buffer.deleteBefore(cursor, unit);
  if (chord === "delete") return buffer.deleteForward(cursor);
  if (chord === "left") return Math.max(0, cursor - 1);
  if (chord === "right") return Math.min(buffer.length, cursor + 1);
  if (chord === "home") return 0;
  if (chord === "end") return buffer.length;
  if (["up", "down", "tab", "escape"].includes(key.name)) return cursor;
  const text = printableKey(key);
  return text ? buffer.insert(text, cursor) : undefined;
}

function useSecretInput({ services, request, draft }: SecretModalProps): number {
  const [, refresh] = useReducer(value => value + 1, 0);
  const move = (next: number) => {
    draft.cursor = next;
    refresh();
  };
  const finish = (submit: boolean) => {
    const value = submit && draft.buffer.length ? draft.buffer.reveal() : undefined;
    draft.buffer.clear();
    move(0);
    services.overlay.answerSecret(value, request);
  };
  useKeyboard(key => {
    if (isKeyEventRelease(key)) return;
    const chord = chordFromKeyEvent(key);
    if (consumeCancellationKeyRepeat(key, chord)) return;
    if (["escape", "ctrl+c"].includes(chord)) {
      key.preventDefault();
      finish(false);
      if (chord === "ctrl+c") services.cancel.abortForeground();
      return;
    }
    const action = request.actions?.find(candidate => candidate.chord === chord);
    if (action) {
      key.preventDefault();
      return action.run();
    }
    if (chord === "ctrl+o" && request.review) {
      key.preventDefault();
      services.overlay.openOperationReview();
      return;
    }
    if (chord === "enter") {
      key.preventDefault();
      return finish(true);
    }
    const next = editDraft(draft, chord, key);
    if (next === undefined) return;
    key.preventDefault();
    move(next);
  });
  usePaste(event => {
    try {
      const text = sanitizeDisplayText(decodePasteBytes(event.bytes)).replace(/\r?\n/g, "");
      if (!isPrintableSequence(text)) return;
      event.preventDefault();
      move(draft.buffer.insert(text, draft.cursor));
    } catch {}
  });
  return draft.cursor;
}

function inputHint(revealed: boolean, length: number): string {
  if (revealed) return length ? "" : "  type or paste the value";
  return length ? `  (${length} chars · not shown)` : "  type password — bullets appear as you type";
}

export function SecretModal(props: SecretModalProps): ReactNode {
  const { theme, request, draft: { buffer }, docked } = props;
  const cursor = useSecretInput(props);
  const revealed = request.reveal === true;
  const mask = revealed ? buffer.reveal() : buffer.masked();
  const title = promptTitle(request, request.title).toUpperCase();
  const hints = [
    "enter submit",
    ...(request.review ? ["ctrl+O view operation"] : []),
    ...(request.actions ?? []).map(action => action.hint),
    "esc cancel",
    "ctrl+C cancel (again to quit)",
  ];
  return (
    <box border borderStyle="rounded" style={{
      flexDirection: "column", width: docked ? "100%" : "70%", borderColor: ACCENT,
      backgroundColor: theme.statusBackground, paddingLeft: 1, paddingRight: 1, paddingTop: 0, paddingBottom: 0,
    }}>
      <box style={{ flexDirection: "row", width: "100%" }}>
        <text style={{ fg: colorHex(theme.background), bg: ACCENT, attributes: TextAttributes.BOLD }}>
          {revealed ? ` ${title} ` : ` SECURE · ${title} `}
        </text>
        <text content=" " />
        <text style={{ fg: theme.muted, attributes: TextAttributes.DIM }}>
          {revealed ? "not written to history" : "never logged or echoed"}
        </text>
      </box>
      <text style={{ fg: theme.foreground }}>{request.prompt}</text>
      <box style={{ flexDirection: "row", width: "100%" }}>
        <text style={{ fg: ACCENT, attributes: TextAttributes.BOLD }}>{revealed ? "value › " : "password › "}</text>
        <text style={{ fg: theme.foreground }}>{mask.slice(0, cursor)}</text>
        <text style={{ fg: ACCENT, attributes: TextAttributes.BOLD }}>▎</text>
        <text style={{ fg: theme.foreground }}>{mask.slice(cursor)}</text>
        <text style={{ fg: theme.muted, attributes: TextAttributes.DIM }}>{inputHint(revealed, mask.length)}</text>
      </box>
      <box style={{ flexDirection: "row", width: "100%" }}>
        <text style={{ fg: theme.cyan, attributes: TextAttributes.BOLD }}>› </text>
        <text style={{ fg: theme.cyan }}>{hints.join("  ·  ")}</text>
      </box>
    </box>
  );
}

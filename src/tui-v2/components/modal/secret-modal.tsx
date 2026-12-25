/** @jsxImportSource @opentui/react */

import { useRef, useState, type ReactNode } from "react";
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

export function SecretModal(props: SecretModalProps): ReactNode {
  const { services, theme, request, draft, docked } = props;
  const buffer = draft.buffer;
  const cursorRef = useRef(draft.cursor);
  const [cursor, setCursor] = useState(cursorRef.current);
  const revealed = request.reveal === true;
  const [mask, setMask] = useState(() =>
    revealed ? buffer.reveal() : buffer.masked(),
  );

  function refreshMask(): void {
    setMask(revealed ? buffer.reveal() : buffer.masked());
  }

  function moveCursor(next: number): void {
    cursorRef.current = next;
    draft.cursor = next;
    setCursor(next);
  }

  function cancel(): void {
    buffer.clear();
    moveCursor(0);
    services.overlay.answerSecret(undefined);
  }

  function submit(): void {
    const value = buffer.reveal();
    buffer.clear();
    moveCursor(0);
    services.overlay.answerSecret(value.length > 0 ? value : undefined);
  }

  useKeyboard((key) => {
    if (isKeyEventRelease(key)) return;
    const chord = chordFromKeyEvent(key);
    if (consumeCancellationKeyRepeat(key, chord)) return;

    if (chord === "escape") {
      key.preventDefault();
      cancel();
      return;
    }
    if (chord === "ctrl+c") {
      key.preventDefault();
      cancel();
      services.cancel.abortForeground();
      return;
    }
    const action = request.actions?.find((candidate) => candidate.chord === chord);
    if (action) {
      key.preventDefault();
      action.run();
      return;
    }
    if (chord === "ctrl+o" && request.review) {
      key.preventDefault();
      services.overlay.openOperationReview();
      return;
    }
    if (chord === "enter") {
      key.preventDefault();
      submit();
      return;
    }
    const unit = deletionUnit(chord);
    if (unit) {
      key.preventDefault();
      moveCursor(buffer.deleteBefore(cursorRef.current, unit));
      refreshMask();
      return;
    }
    if (chord === "delete") {
      key.preventDefault();
      moveCursor(buffer.deleteForward(cursorRef.current));
      refreshMask();
      return;
    }
    if (chord === "left" || chord === "home") {
      key.preventDefault();
      moveCursor(chord === "left" ? Math.max(0, cursorRef.current - 1) : 0);
      return;
    }
    if (chord === "right" || chord === "end") {
      key.preventDefault();
      const end = buffer.length;
      moveCursor(chord === "right" ? Math.min(end, cursorRef.current + 1) : end);
      return;
    }
    if (key.ctrl || key.meta || key.option || key.super) return;
    if (["up", "down", "tab", "escape"].includes(key.name)) {
      key.preventDefault();
      return;
    }

    const reportedSequence =
      typeof key.sequence === "string" ? key.sequence : "";
    const seq = isPrintableSequence(reportedSequence)
      ? reportedSequence
      : key.name.length === 1 && isPrintableSequence(key.name)
        ? key.name
        : "";
    if (!seq) return;
    key.preventDefault();
    moveCursor(buffer.insert(seq, cursorRef.current));
    refreshMask();
  });

  usePaste((event) => {
    try {
      const text = sanitizeDisplayText(decodePasteBytes(event.bytes));
      if (!text || !isPrintableSequence(text.replace(/\r?\n/g, ""))) return;
      event.preventDefault();
      const cleaned = text.replace(/\r?\n/g, "");
      if (!cleaned) return;
      const buf = buffer;
      moveCursor(buf.insert(cleaned, cursorRef.current));
      refreshMask();
    } catch {
    }
  });

  return (
    <box
      border
      borderStyle="rounded"
      style={{
        flexDirection: "column",
        width: docked ? "100%" : "70%",
        borderColor: ACCENT,
        backgroundColor: theme.statusBackground,
        paddingLeft: 1,
        paddingRight: 1,
        paddingTop: 0,
        paddingBottom: 0,
      }}
    >
      <box style={{ flexDirection: "row", width: "100%" }}>
        <text
          style={{
            fg: colorHex(theme.background),
            bg: ACCENT,
            attributes: TextAttributes.BOLD,
          }}
        >
          {revealed
            ? ` ${request.title.toUpperCase()} `
            : ` SECURE · ${request.title.toUpperCase()} `}
        </text>
        <text content=" " />
        <text style={{ fg: theme.muted, attributes: TextAttributes.DIM }}>
          {revealed ? "not written to history" : "never logged or echoed"}
        </text>
      </box>
      <text style={{ fg: theme.foreground }}>{request.prompt}</text>
      <box style={{ flexDirection: "row", width: "100%" }}>
        <text style={{ fg: ACCENT, attributes: TextAttributes.BOLD }}>
          {revealed ? "value › " : "password › "}
        </text>
        <text style={{ fg: theme.foreground }}>{mask.slice(0, cursor)}</text>
        <text style={{ fg: ACCENT, attributes: TextAttributes.BOLD }}>▎</text>
        <text style={{ fg: theme.foreground }}>{mask.slice(cursor)}</text>
        <text style={{ fg: theme.muted, attributes: TextAttributes.DIM }}>
          {mask.length > 0
            ? revealed
              ? ""
              : `  (${String(mask.length)} chars · not shown)`
            : revealed
              ? "  type or paste the value"
              : "  type password — bullets appear as you type"}
        </text>
      </box>
      <box style={{ flexDirection: "row", width: "100%" }}>
        <text style={{ fg: theme.cyan, attributes: TextAttributes.BOLD }}>› </text>
        <text style={{ fg: theme.cyan }}>
          {[
            "enter submit",
            ...(request.review ? ["ctrl+O view operation"] : []),
            ...(request.actions ?? []).map((action) => action.hint),
            "esc cancel",
            "ctrl+C cancel (again to quit)",
          ].join("  ·  ")}
        </text>
      </box>
    </box>
  );
}

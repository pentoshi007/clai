
import { TextareaRenderable, TextBuffer, TextRenderable, stringToStyledText, StyledText } from "@opentui/core";
import { composerCharacterOffset, setComposerCharacterOffset } from "../composer/composer-cursor.js";
import { sanitizeDisplayText, sanitizeDisplayTextChunks } from "../../ui-core/rendering/sanitize-display.js";
import { graphemes } from "../../ui-core/rendering/text-width.js";

let patched = false;

function isStyledText(value: unknown): value is StyledText {
  return (
    value instanceof StyledText ||
    (typeof value === "object" &&
      value !== null &&
      Array.isArray((value as { chunks?: unknown }).chunks))
  );
}

export function sanitizeOpenTuiTextContent(value: unknown): string | StyledText {
  if (value == null) return " ";
  if (typeof value === "string") {
    const sanitized = sanitizeDisplayText(value);
    return sanitized.length === 0 ? " " : sanitized;
  }
  if (isStyledText(value)) {
    if (!value.chunks || value.chunks.length === 0) return " ";
    const sanitized = sanitizeStyledText(value);
    return sanitized.chunks.length === 0 ? " " : sanitized;
  }
  try {
    const sanitized = sanitizeDisplayText(String(value));
    return stringToStyledText(sanitized.length === 0 ? " " : sanitized);
  } catch {
    return " ";
  }
}

function alignStyles(value: StyledText) {
  const chunks = sanitizeDisplayTextChunks(value.chunks).filter((chunk) => chunk.text.length > 0);
  if (chunks.length < 2 || chunks.every(chunk => /^[\x00-\x7f]*$/.test(chunk.text))) return chunks;
  const text = chunks.map(chunk => chunk.text).join("");
  const segments = graphemes.segment(text);
  let offset = 0;
  let start = 0;
  const aligned = [];
  for (const chunk of chunks) {
    offset += chunk.text.length;
    if (offset <= start) continue;
    const last = segments.containing(offset - 1)!;
    const end = last.index + last.segment.length;
    const part = text.slice(start, end);
    aligned.push(part === chunk.text ? chunk : { ...chunk, text: part });
    start = end;
  }
  return aligned;
}

function sanitizeStyledText(value: StyledText): StyledText {
  const chunks = alignStyles(value);
  return chunks.length === value.chunks.length && chunks.every((chunk, index) => chunk === value.chunks[index])
    ? value
    : new StyledText(chunks);
}

function insertJoinedText(editor: TextareaRenderable, value: string): boolean {
  if (!value) return false;
  if (editor.hasSelection()) editor.deleteSelection();
  const text = editor.plainText;
  if (!text || (/^[\x00-\x7f]+$/.test(value) && /^[\x00-\x7f]+$/.test(text))) return false;
  const start = composerCharacterOffset(editor, text);
  const end = start + value.length;
  const next = text.slice(0, start) + value + text.slice(start);
  const parts = graphemes.segment(next);
  const last = parts.containing(end - 1)!;
  const caret = last.index + last.segment.length;
  if (caret === end && parts.containing(start)?.index === start) return false;
  editor.editBuffer.replaceTextOwned(next);
  setComposerCharacterOffset(editor, next, caret, editor.ctx.widthMethod);
  return true;
}

export function patchOpenTuiTextContent(): void {
  if (patched) return;
  patched = true;

  const insertText = TextareaRenderable.prototype.insertText;
  TextareaRenderable.prototype.insertText = function (text): void {
    if (!insertJoinedText(this, text)) insertText.call(this, text);
  };

  const setStyledText = TextBuffer.prototype.setStyledText;
  TextBuffer.prototype.setStyledText = function (value: StyledText): void {
    setStyledText.call(this, sanitizeStyledText(value));
  };

  const proto = TextRenderable.prototype as unknown as {
    content: unknown;
  };
  const desc = Object.getOwnPropertyDescriptor(proto, "content");
  if (!desc?.set || !desc.get) return;

  const originalSet = desc.set;
  Object.defineProperty(proto, "content", {
    configurable: true,
    enumerable: desc.enumerable ?? true,
    get: desc.get,
    set(value: unknown) {
      originalSet.call(this, sanitizeOpenTuiTextContent(value));
    },
  });
}

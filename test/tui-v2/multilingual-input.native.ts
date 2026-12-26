import assert from "node:assert/strict";
import { TextareaRenderable, TextBuffer, TextRenderable } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { installComplexTextRepaint } from "../../src/tui-v2/bootstrap/complex-text-repaint.js";
import { patchOpenTuiTextContent } from "../../src/tui-v2/bootstrap/patch-opentui-text.js";
import { composerCharacterOffset, setComposerCharacterOffset } from "../../src/tui-v2/composer/composer-cursor.js";
import { graphemes, renderColumns } from "../../src/ui-core/rendering/text-width.js";
import { layoutUserPrompt } from "../../src/ui-core/rendering/user-message-wrap.js";

const samples = [
  "हिन्दी", "किताब", "स्त्री", "हि", "क्षेत्र", "বাংলা", "தமிழ்", "తెలుగు", "ക്ഷി", "සිංහල", "คำ", "ខ្មែរ",
  "한글", "안", "日本語", "變數", "e\u0301", "שָׁלוֹם", "عَرَبِيّ", "переменная", "🇰🇷", "👩🏽‍💻", "👨‍👩‍👧‍👧", "❤",
];
patchOpenTuiTextContent();
const fallback = renderColumns("❤");
const setup = await createTestRenderer({ width: 56, height: 6, useThread: false, kittyKeyboard: true });
const { renderer, mockInput, captureCharFrame, renderOnce } = setup;
installComplexTextRepaint(renderer, { TERM_PROGRAM: "iTerm.app" });
const measure = TextBuffer.create(renderer.widthMethod);
const editor = new TextareaRenderable(renderer, { width: 54, height: 4 });
renderer.root.add(editor);
editor.focus();

async function typeIdentifier(word: string): Promise<void> {
  const identifier = `id_${word}_नाम`;
  editor.setText("");
  for (const scalar of identifier) await mockInput.pressKey(scalar);
  await renderOnce();
  assert.equal(editor.plainText, identifier);
  assert.equal(composerCharacterOffset(editor), identifier.length);
  assert.ok(captureCharFrame().includes(identifier), `dropped letters for ${word}`);
  measure.setText(identifier);
  assert.equal(editor.cursorOffset, measure.length, `cursor after ${word}`);
  assert.ok(renderColumns(identifier) >= measure.length);
  const prefix = `id_${word}`;
  setComposerCharacterOffset(editor, identifier, prefix.length, renderer.widthMethod);
  assert.equal(composerCharacterOffset(editor), prefix.length);
  editor.deleteCharBackward();
  const part = graphemes.segment(prefix).containing(prefix.length - 1)!;
  assert.equal(editor.plainText, `${prefix.slice(0, part.index)}_नाम`);
}

try {
  await renderOnce();
  for (const word of samples) await typeIdentifier(word);
  editor.setText("e_id");
  editor.setCursor(0, 1);
  editor.insertText("\u0301");
  assert.equal(editor.plainText, "e\u0301_id");
  editor.undo();
  assert.equal(editor.plainText, "e_id");
  editor.redo();
  assert.equal(editor.plainText, "e\u0301_id");
  editor.insertText("한");
  assert.equal(editor.plainText, "e\u0301한_id");
  editor.setText("");
  await mockInput.pasteBracketedText("id_हिन्दी\n한국어_👩🏽‍💻");
  assert.equal(editor.plainText, "id_हिन्दी\n한국어_👩🏽‍💻");
} finally {
  measure.destroy();
  renderer.destroy();
}
assert.equal(renderColumns("❤"), fallback, "release native width measurements on unmount");

const prompt = await createTestRenderer({ width: 12, height: 16, useThread: false });
installComplexTextRepaint(prompt.renderer, { TERM_PROGRAM: "iTerm.app" });
try {
  const text = `안녕하세요한국어식별자_${samples.join("_")}`;
  const layout = layoutUserPrompt(text, 12, 0, true);
  prompt.resize(12, layout.totalRows);
  for (const content of layout.lines) {
    prompt.renderer.root.add(new TextRenderable(prompt.renderer, { content, height: 1, width: 12, wrapMode: "none" }));
  }
  await prompt.renderOnce();
  assert.equal(prompt.captureCharFrame().split("\n").map(line => line.trimEnd()).join(""), text);
} finally {
  prompt.renderer.destroy();
}
console.log("Native multilingual input and narrow prompts passed");

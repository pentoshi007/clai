import { act, createElement } from "react";
import { testRender } from "@opentui/react/test-utils";
import { createCompositionRoot } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { ServicesProvider } from "../../src/ui-core/react/providers.js";
import { App } from "../../src/tui-v2/app/App.js";
import { patchOpenTuiTextContent } from "../../src/tui-v2/bootstrap/patch-opentui-text.js";
import { installComplexTextRepaint } from "../../src/tui-v2/bootstrap/complex-text-repaint.js";
import assert from "node:assert/strict";
import { fg, ScrollBoxRenderable, StyledText, TextRenderable } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { stripAnsiSequences } from "../../src/ui-core/rendering/sanitize-display.js";

const setup = await createTestRenderer({ width: 18, height: 3, bufferedOutput: "stdout", useThread: false });
const { renderer } = setup;
installComplexTextRepaint(renderer, {});
let output = "";
renderer.stdout._write = (chunk, _encoding, callback) => {
  output += chunk.toString();
  callback();
};
const scroll = new ScrollBoxRenderable(renderer, { width: "100%", height: 1, scrollY: true });
scroll.verticalScrollbarOptions = { visible: false, showArrows: false };
renderer.root.add(scroll);
renderer.root.add(new TextRenderable(renderer, { content: "unrelated row" }));
const lines = ["श्री", " ", "स्त्री", " ", "किताब", "कितनी", "한국어", "नमस्ते हिन्दी", "abc", "abd"];
for (const content of lines) scroll.add(new TextRenderable(renderer, { content, height: 1, flexShrink: 0 }));

async function scrollTo(index: number): Promise<string> {
  output = "";
  scroll.scrollTo(index);
  await setup.renderOnce();
  await renderer.idle();
  assert.equal(setup.captureCharFrame().split("\n")[0]!.trimEnd(), lines[index]!.trimEnd());
  const written = stripAnsiSequences(output);
  assert.ok(!written.includes("unrelated row"));
  return written;
}

try {
  await setup.renderOnce();
  await renderer.idle();
  assert.match(await scrollTo(1), /^ {2,}$/, "erase both base consonants of श्री");
  assert.ok((await scrollTo(2)).includes("स्त्री"));
  assert.match(await scrollTo(3), /^ {3,}$/, "erase all three base consonants of स्त्री");
  await scrollTo(4);
  assert.ok((await scrollTo(5)).includes("कितनी"), "rewrite the shared prefix with the rest of the word");
  assert.equal(await scrollTo(5), "");
  for (const index of [6, 7, 6, 5, 4, 3, 2, 1, 0, 8]) await scrollTo(index);
  assert.equal(await scrollTo(9), "d", "keep incremental ASCII updates");
  setup.resize(12, 4);
  await setup.renderOnce();
  await scrollTo(0);
  assert.match(await scrollTo(1), /^ {2,}$/);
} finally {
  renderer.destroy();
}
console.log("Native multilingual scroll passed");

patchOpenTuiTextContent();
const services = createCompositionRoot({
  noHistory: true, provider: "openai", model: "test-model",
  capabilities: detectCapabilities({ env: {}, stdoutIsTTY: true, stdinIsTTY: true, columns: 62, rows: 16 }),
  persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
});
const app = await testRender(createElement(ServicesProvider, { services, children: createElement(App) }), {
  width: 62, height: 16, useThread: false, kittyKeyboard: true,
});
installComplexTextRepaint(app.renderer);
const samples = ["नमस्ते हिन्दी", "कितनी किताबें", "श्री स्त्री प्रश्न", "क्षि क्षेत्र", "안녕하세요 한국어", "café 👩‍💻"];
const rows = Array.from({ length: 90 }, (_, i) => `${i.toString().padStart(2, "0")}• ${samples[i % samples.length]} END`);
async function pagerFrame(action: () => unknown): Promise<string> {
  await act(async () => { await action(); });
  await act(async () => { await app.flush(); });
  await app.renderer.idle();
  const frame = app.captureCharFrame();
  const visible = [...frame.matchAll(/(\d\d)• /g)];
  assert.ok(visible.length >= 3, frame);
  for (const match of visible) assert.ok(frame.includes(rows[Number(match[1])]!), frame);
  assert.doesNotMatch(frame, /\ufffd/);
  return frame;
}
try {
  const first = await pagerFrame(() => services.overlay.openPager("हिन्दी", rows.join("\n"), undefined, undefined, "plain"));
  assert.ok(first.includes(rows[0]!));
  const down = await pagerFrame(() => app.mockInput.pressKey("\x1b[6~"));
  assert.ok(!down.includes(rows[0]!));
  await pagerFrame(() => app.resize(42, 13));
  const bottom = await pagerFrame(() => app.mockInput.pressKey("\x1b[F"));
  assert.ok(bottom.includes(rows.at(-1)!));
  await pagerFrame(() => app.mockInput.pressKey("\x1b[5~"));
  const top = await pagerFrame(() => app.mockInput.pressKey("\x1b[H"));
  assert.ok(top.includes(rows[0]!));
} finally {
  await act(async () => { services.dispose(); app.renderer.destroy(); });
  await app.renderer.idle();
}
console.log("Native multilingual pager passed");

const wide = await createTestRenderer({ width: 32, height: 2, bufferedOutput: "stdout", useThread: false });
installComplexTextRepaint(wide.renderer, { TERM_PROGRAM: "iTerm.app" });
wide.renderer.stdout._write = (chunk, _encoding, callback) => {
  output += chunk.toString();
  callback();
};
try {
  const id = new TextRenderable(wide.renderer, { content: "" });
  wide.renderer.root.add(id);
  for (const [word, cells] of [["किताब", 5], ["한국어", 6], ["हिन्दी", 4], ["বাংলা ভাষায় কথা বলি", 18], ["தமிழ்", 4], ["é", 1], ["👩‍💻", 2]] as const) {
    output = "";
    id.content = new StyledText([fg("#00ffff")(word), fg("#ffffff")("_name")]);
    await wide.renderOnce();
    await wide.renderer.idle();
    assert.ok(wide.captureCharFrame().includes(word + "_name"));
    assert.ok(output.includes(`\x1b[1;${cells + 1}H`), `misplaced suffix after ${word}`);
  }
} finally {
  wide.renderer.destroy();
}

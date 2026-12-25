import assert from "node:assert/strict";
import { act, createElement } from "react";
import { testRender } from "@opentui/react/test-utils";
import { RGBA, TextRenderable, type Renderable } from "@opentui/core";
import { App } from "../../src/tui-v2/app/App.js";
import { UserMessage } from "../../src/tui-v2/components/transcript/user-message.js";
import { TerminalDimensionsContext } from "../../src/tui-v2/hooks/terminal-dimensions.js";
import { themeFor } from "../../src/ui-core/rendering/theme.js";
import { ServicesProvider } from "../../src/ui-core/react/providers.js";
import { createCompositionRoot } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { EventSequencer, createCountingIdFactory } from "../../src/app/events/sequencer.js";
import { asPlanId, asSessionId, asTurnId } from "../../src/app/events/app-event.js";
import { createPlan } from "../../src/store/plan.js";

const HEIGHT = 40;
const LONG_PROMPT = Array.from({ length: 12 }, (_, index) => `prompt line ${index + 1} keeps going to exercise wrapping`).join("\n") + " https://example.org/last";

for (const width of [100, 140]) {
  const services = createCompositionRoot({
    noHistory: true,
    persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
    capabilities: detectCapabilities({ env: { COLORTERM: "truecolor" }, stdoutIsTTY: true, stdinIsTTY: true, columns: width, rows: HEIGHT }),
  });
  const plan = createPlan({ sessionId: services.session.sessionId, goal: "Prompt layout", detail: "native", taskTitles: ["Inspect", "Verify"], kind: "ui" });
  plan.status = "in_progress";
  services.plan.observe(new EventSequencer(services.session.sessionId).build("plan-updated", { planId: asPlanId("prompt-layout"), plan }));
  const seq = new EventSequencer(asSessionId("prompt-layout"), createCountingIdFactory("prompt"));
  services.transcript.dispatch(seq.build("turn-started", { prompt: LONG_PROMPT }, asTurnId("prompt-turn")));
  services.session.enqueue("queued follow-up");
  const setup = await testRender(createElement(ServicesProvider, { services, children: createElement(App) }), { width, height: HEIGHT, useThread: false, useMouse: true });
  const settle = async (action: () => unknown = () => undefined): Promise<string[]> => {
    await act(async () => { await action(); await setup.flush(); });
    return setup.captureCharFrame().split("\n");
  };
  try {
    const userItemId = [...services.transcript.getState().byId.values()].find(item => item.kind === "user")!.id;
    const disclosure = () => setup.renderer.root.findDescendantById(`${userItemId}-disclosure`);
    let frame = await settle();
    await act(async () => { await setup.waitFor(() => disclosure() !== undefined); });
    frame = await settle();

    const firstRow = frame.findIndex(line => line.includes("prompt line 1 "));
    const toggleRow = frame.findIndex(line => line.includes("+ click to expand"));
    assert.ok(firstRow >= 0 && toggleRow > firstRow, frame.join("\n"));
    assert.equal(toggleRow - firstRow, 5, "a collapsed prompt keeps five text rows plus its disclosure");
    assert.equal(frame[toggleRow]!.indexOf("+ click"), frame[firstRow]!.indexOf("prompt line 1"), "disclosure aligns with the prompt text column");
    assert.match(frame[toggleRow]!, /\(\d+ more lines\)/);
    const textLeft = frame[firstRow]!.indexOf("prompt line 1");
    for (let row = firstRow + 1; row < toggleRow; row += 1) {
      assert.equal(frame[row]!.search(/\S/), textLeft, "continuation rows share the prompt text column");
    }
    assert.equal(frame[firstRow]!.indexOf("› "), textLeft - 2, "the classic prompt mark leads the first row");

    const prompt = setup.renderer.root.findDescendantById(userItemId)!;
    const cardRight = prompt.x + prompt.width - 1;
    const queueTop = frame.findIndex(line => line.includes("╭─ queued"));
    assert.equal(frame[queueTop]!.indexOf("╮"), cardRight, "queue panel matches the transcript width");
    const composerRow = frame.findIndex(line => line.startsWith("━"));
    if (width >= 120) assert.match(frame[composerRow - 1]!, /╰─+╯╰─+╯/, "Tasks reaches the composer beside the queue with no spacer");

    const target = disclosure()!;
    frame = await settle(() => setup.mockMouse.click(target.x, target.y));
    assert.equal(services.overlay.getState().kind, "none", "the disclosure toggles in place");
    assert.ok(frame.some(line => line.includes("- click to collapse")));
    assert.ok(frame.some(line => line.includes("prompt line 12")));

    const textRow = frame.findIndex(line => line.includes("prompt line 2 "));
    await settle(() => setup.mockMouse.click(frame[textRow]!.indexOf("prompt line 2") + 2, textRow));
    const state = services.overlay.getState();
    assert.equal(state.kind, "pager", "clicking the prompt opens the pager directly");
    assert.equal(state.kind === "pager" ? state.body : "", LONG_PROMPT);
  } finally {
    await act(async () => {
      while (services.session.getState().queued.length) services.session.removeQueued(0);
      services.dispose();
      setup.renderer.destroy();
    });
    await setup.renderer.idle();
  }
}
async function cardLayout(text: string): Promise<{ height: number; rows: readonly string[]; background: boolean }> {
  const theme = themeFor("dark");
  const setup = await testRender(createElement(TerminalDimensionsContext.Provider, {
    value: { width: 80, height: 8 },
    children: createElement(UserMessage, {
      item: { kind: "user", id: "card", text, done: true },
      theme,
      onOpen() {},
      contentWidth: 60,
    }),
  }), { width: 80, height: 8, useThread: false });
  try {
    await act(async () => { await setup.flush(); });
    const card = setup.renderer.root.findDescendantById("card")!;
    const frame = setup.captureSpans();
    const userBg = RGBA.fromHex(theme.userBg).toInts().join();
    const foreground = RGBA.fromHex(theme.foreground).toInts();
    const spansByRow = frame.lines.slice(card.y, card.y + card.height).map(line => line.spans);
    for (const spans of spansByRow) {
      const promptSpan = spans.find(span => /\w/.test(span.text));
      assert.deepEqual(promptSpan?.fg.toInts(), foreground, "prompt uses the theme foreground");
    }
    const rows = spansByRow.map(spans => spans.map(span => span.text).join("").slice(card.x, card.x + card.width).trimEnd());
    const background = spansByRow.every(spans => spans.every(span => span.bg.toInts().join() === userBg));
    return { height: card.height, rows, background };
  } finally {
    await act(async () => { setup.renderer.destroy(); });
    await setup.renderer.idle();
  }
}

assert.deepEqual(await cardLayout("one line prompt"), { height: 1, rows: [" › one line prompt"], background: true }, "a single-line prompt matches the classic row");
assert.deepEqual(await cardLayout("first line\nsecond line"), { height: 2, rows: [" › first line", "   second line"], background: true }, "continuation rows indent under the text like classic");
assert.deepEqual(await cardLayout("first\nsecond\nthird"), { height: 3, rows: [" › first", "   second", "   third"], background: true }, "the mark appears only on the first row");
console.log("Native prompt layout passed: aligned collapsible prompt, direct pager, transcript-width queue beside a full-height tasks pane, classic prompt mark");

function selectableBuffers(node: Renderable): TextRenderable[] {
  if (node instanceof TextRenderable) return node.selectable ? [node] : [];
  return node.getChildren().flatMap(selectableBuffers);
}

const paste = Array.from({ length: 2049 }, (_, i) => `row ${i}: 日本語 🧪 https://example.org/${i}`).join("\n");
const expanded = await testRender(createElement(TerminalDimensionsContext.Provider, {
  value: { width: 100, height: 32 },
  children: createElement("scrollbox", {}, createElement(UserMessage, {
    item: { kind: "user", id: "large-paste", text: paste, done: true },
    theme: themeFor("dark"), contentWidth: 96, revealed: true, onOpen() {},
  })),
}), { width: 100, height: 32, useThread: false });
try {
  await act(async () => { await expanded.flush(); });
  const buffers = selectableBuffers(expanded.renderer.root.findDescendantById("large-paste")!);
  assert.ok(buffers.length < 50, `expanded paste allocated ${buffers.length} native text buffers`);
  assert.equal(buffers.map(node => node.plainText).join("\n"), paste);
  assert.ok(buffers.at(-1)!.textNode.gatherWithInheritedStyle().some(chunk => chunk.link?.url === "https://example.org/2048"));
} finally {
  await act(async () => { expanded.renderer.destroy(); });
  await expanded.renderer.idle();
}

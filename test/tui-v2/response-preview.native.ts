import assert from "node:assert/strict";
import { act, createElement } from "react";
import { testRender } from "@opentui/react/test-utils";
import { App } from "../../src/tui-v2/app/App.js";
import { transcriptScrollPort } from "../../src/tui-v2/components/transcript/transcript-scroll-port.js";
import { ServicesProvider } from "../../src/ui-core/react/providers.js";
import { createCompositionRoot } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { hydrateSessionVisual, serializeForHistory } from "../../src/ui-core/state/transcript-hydrate.js";
import { EventSequencer } from "../../src/app/events/sequencer.js";
import { asTurnId } from "../../src/app/events/app-event.js";

const services = createCompositionRoot({
  noHistory: true,
  persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
  capabilities: detectCapabilities({ env: { COLORTERM: "truecolor" }, stdoutIsTTY: true, stdinIsTTY: true, columns: 100, rows: 36 }),
});
const repeat = "—\n\n".repeat(7750);
const text = `REPLY_START\n\n${repeat}HIDDEN_NEEDLE\n${repeat}REPLY_END`;
const earlier = Array.from({ length: 1811 }, (_, index) => ({
  kind: "user" as const, id: `prompt-${index}`, text: `PROMPT_${index}`, done: true,
}));
const history = [...earlier,
  { kind: "assistant" as const, id: "oversized", text, done: true, streaming: false },
  { kind: "user" as const, id: "last", text: "AFTER_RESPONSE", done: true },
];
services.transcript.hydrate(hydrateSessionVisual(history, []).state);
const setup = await testRender(createElement(ServicesProvider, { services, children: createElement(App) }), {
  width: 100, height: 36, useThread: false, useMouse: true, kittyKeyboard: true,
});

async function settle(action: () => unknown = () => undefined): Promise<string> {
  await act(async () => { await action(); });
  await act(async () => { await setup.flush(); await setup.renderer.idle(); });
  return setup.captureCharFrame();
}

async function checkNavigation(): Promise<void> {
  const frame = await settle();
  assert.match(frame, /REPLY_START/);
  assert.match(frame, /REPLY_END/);
  assert.match(frame, /AFTER_RESPONSE/);
  assert.doesNotMatch(frame, /HIDDEN_NEEDLE/);
  assert.ok(transcriptScrollPort.metrics.linesAbove < 200, "the native buffer must not mount all 31k rows");
  await settle(() => transcriptScrollPort.scrollBy(-10));
  assert.equal(transcriptScrollPort.metrics.linesBelow, 10);
  assert.match(await settle(() => transcriptScrollPort.scrollToTop()), /PROMPT_0\b/);
  const button = setup.renderer.root.findDescendantById("jump-to-latest");
  assert.ok(button);
  const latest = await settle(() => setup.mockMouse.click(button.x + 1, button.y));
  assert.match(latest, /AFTER_RESPONSE/);
  assert.equal(transcriptScrollPort.metrics.linesBelow, 0);
  assert.ok(!transcriptScrollPort.metrics.hasNewerContent);
}

async function checkFullText(): Promise<void> {
  await settle(() => transcriptScrollPort.scrollToBottom());
  const rows = setup.captureCharFrame().split("\n");
  const y = rows.findIndex(row => row.includes("click to show full text"));
  assert.ok(y >= 0, rows.join("\n"));
  await settle(() => setup.mockMouse.click(rows[y]!.indexOf("click") + 1, y));
  assert.equal(services.overlay.getState().kind, "none", "the full reply opens in the transcript, not a pager");
  assert.equal(services.transcript.getState().itemOverrides.get("oversized"), true);
  await act(async () => { await setup.waitForFrame(frame => frame.includes("REPLY_END") && frame.includes("click to collapse")); });
  assert.doesNotMatch(setup.captureCharFrame(), /click to show full text/);
  assert.ok(transcriptScrollPort.metrics.linesAbove > 30_000, "the whole reply is mounted in the transcript");
  const chunks = setup.renderer.root.findDescendantById("oversized-full")?.getChildren() ?? [];
  assert.ok(chunks.length > 100, `the reply renders as many bounded chunks, got ${chunks.length}`);
  const middle = await settle(() => transcriptScrollPort.scrollBy(-Math.floor(transcriptScrollPort.metrics.linesAbove / 2)));
  assert.match(middle, /—/);
  assert.doesNotMatch(middle, /click to (show full text|collapse)/);
  const end = (await settle(() => transcriptScrollPort.scrollToBottom())).split("\n");
  const cy = end.findIndex(row => row.includes("click to collapse"));
  await settle(() => setup.mockMouse.click(end[cy]!.indexOf("click") + 1, cy));
  assert.equal(services.transcript.getState().itemOverrides.get("oversized"), false);
  await act(async () => { await setup.waitForFrame(frame => frame.includes("click to show full text")); });
  await settle(() => transcriptScrollPort.scrollToBottom());
  assert.ok(transcriptScrollPort.metrics.linesAbove < 200, "collapsing unmounts the full reply");
  await settle(() => setup.mockInput.pressKey("r", { ctrl: true }));
  await settle(() => setup.mockInput.typeText("hidden_needle"));
  await act(async () => { await setup.waitForFrame(frame => frame.includes("HIDDEN_NEEDLE")); });
  assert.ok(transcriptScrollPort.metrics.linesAbove < 200);
  await settle(() => setup.mockInput.pressEscape());
  const saved = serializeForHistory(services.transcript.getState(), () => "");
  assert.equal(saved.length, history.length);
  const restored = saved.at(-2);
  assert.ok(restored?.kind === "assistant" && restored.text === text);
}

async function checkStreaming(): Promise<void> {
  const seq = new EventSequencer(services.session.sessionId);
  const turn = asTurnId("preview-stream");
  const delta = (chunk: string) => settle(() => new Promise<void>(resolve => {
    const unsubscribe = services.transcript.subscribe(() => { unsubscribe(); resolve(); });
    services.transcript.dispatch(seq.build("assistant-delta", { text: chunk }, turn));
  }));
  await settle(() => transcriptScrollPort.scrollToBottom());
  assert.match(await delta("NORMAL_START\n"), /NORMAL_START/);
  const folded = await delta(text);
  assert.match(folded, /NORMAL_START/);
  assert.match(folded, /REPLY_END/);
  assert.match(await delta("\nSTREAM_TAIL"), /STREAM_TAIL/);
  const body = `NORMAL_START\n${text}\nSTREAM_TAIL`;
  await settle(() => services.transcript.dispatch(seq.build("assistant-message", { messageId: seq.ids.message(), text: body }, turn)));
  assert.match(await settle(() => setup.resize(70, 28)), /STREAM_TAIL/);
  assert.ok(transcriptScrollPort.metrics.linesAbove < 200);
  const state = services.transcript.getState();
  const item = state.byId.get(state.order.at(-1)!);
  assert.ok(item?.kind === "assistant" && !item.streaming && item.text === body);
}

try {
  await checkNavigation();
  await checkFullText();
  await checkStreaming();
} finally {
  await act(async () => { services.dispose(); setup.renderer.destroy(); });
}
console.log("Native response preview passed");

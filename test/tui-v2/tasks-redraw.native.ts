import assert from "node:assert/strict";
import { act, createElement } from "react";
import { testRender } from "@opentui/react/test-utils";
import { asPlanId, asToolCallId, asTurnId } from "../../src/app/events/app-event.js";
import { EventSequencer } from "../../src/app/events/sequencer.js";
import { createPlan } from "../../src/store/plan.js";
import { App } from "../../src/tui-v2/app/App.js";
import { installComplexTextRepaint } from "../../src/tui-v2/bootstrap/complex-text-repaint.js";
import { patchOpenTuiTextContent } from "../../src/tui-v2/bootstrap/patch-opentui-text.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { createCompositionRoot } from "../../src/ui-core/bootstrap/composition-root.js";
import { ServicesProvider } from "../../src/ui-core/react/providers.js";
import { stripAnsiSequences } from "../../src/ui-core/rendering/sanitize-display.js";
import { EMPTY_TRANSCRIPT_STATE, type ToolItem } from "../../src/ui-core/state/transcript-types.js";

patchOpenTuiTextContent();
const services = createCompositionRoot({
  noHistory: true, provider: "openai", model: "offline",
  persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
  capabilities: detectCapabilities({ env: { COLORTERM: "truecolor" }, stdoutIsTTY: true, stdinIsTTY: true, columns: 143, rows: 40 }),
});
const plan = createPlan({ sessionId: services.session.sessionId, goal: "Multilingual rendering", detail: "", taskTitles: ["Check", "Test", "Verify"], kind: "bugfix" });
plan.status = "in_progress";
plan.tasks[0]!.state = "in_progress";
const sequencer = new EventSequencer(services.session.sessionId);
services.plan.observe(sequencer.build("plan-updated", { planId: asPlanId("tasks"), plan }));
const app = await testRender(createElement(ServicesProvider, { services, children: createElement(App) }), {
  width: 143, height: 40, bufferedOutput: "stdout", useThread: false,
});
installComplexTextRepaint(app.renderer, { TERM_PROGRAM: "iTerm.app" });
assert.equal(app.renderer.widthMethod, "unicode-wide");
let output = "";
app.renderer.stdout._write = (chunk, _encoding, callback) => {
  output += chunk.toString();
  callback();
};

async function display(text: string): Promise<string[]> {
  output = "";
  const item: ToolItem = {
    id: text, sequence: 1, turnId: asTurnId("turn"), timestamp: 0, kind: "tool", toolCallId: asToolCallId(text),
    name: "shell.exec", argsDisplay: "echo", status: "ok", exitCode: undefined, summary: "", artifactPath: undefined,
    reason: undefined, outputBytes: Buffer.byteLength(text), fileChanges: undefined,
  };
  await act(async () => {
    services.session.spool.replace(item.toolCallId, text);
    services.transcript.hydrate({ ...EMPTY_TRANSCRIPT_STATE, order: [item.id], byId: new Map([[item.id, item]]) });
  });
  await act(async () => { await app.flush(); await app.renderer.idle(); });
  return app.captureCharFrame().split("\n");
}

function replaySpacingMarks(cells: string[], row: number): void {
  for (const run of output.split(/(?=\x1b\[\d+;\d+H)/)) {
    const position = /^\x1b\[(\d+);(\d+)H/.exec(run);
    if (!position || Number(position[1]) !== row + 1) continue;
    let x = Number(position[2]) - 1;
    for (const glyph of stripAnsiSequences(run)) cells[x++] = glyph;
  }
}

try {
  await act(async () => { await app.flush(); });
  const previous = await display("previous");
  const pane = app.renderer.root.findDescendantById("tasks-pane");
  assert.ok(pane);
  const sample = JSON.stringify(["किताब", "किताब", "@1;1Hकिताब                @2;1H                   \u001b]12;#ffffff\u0007@0 q@1;1H"]);
  const frame = await display(sample);
  const row = frame.findIndex(line => line.includes("किताब"));
  assert.ok(row >= 0);
  const cells = Array.from(previous[row]!);
  const expected = cells.slice(pane.x).join("");
  assert.ok(expected.startsWith("│"));
  replaySpacingMarks(cells, row);
  assert.equal(cells.slice(pane.x).join(""), expected, "shell output must not cross the Tasks border");
  assert.ok(cells.join("").includes(sample.slice(0, 86)), "the three spaced words must retain their following text");
  await display(`21 │ └─ ${sample}`);
  replaySpacingMarks(cells, row);
  assert.equal(cells.slice(pane.x).join(""), expected);
  await display("next");
  replaySpacingMarks(cells, row);
  assert.equal(cells.slice(pane.x).join(""), expected, "scrolling away must repair the original row");
} finally {
  await act(async () => { services.dispose(); app.renderer.destroy(); });
  await app.renderer.idle();
}
console.log("Native task pane redraw passed");

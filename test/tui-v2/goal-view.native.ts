import assert from "node:assert/strict";
import { act, createElement } from "react";
import { testRender } from "@opentui/react/test-utils";
import { App } from "../../src/tui-v2/app/App.js";
import { createCompositionRoot } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { ServicesProvider } from "../../src/ui-core/react/providers.js";

const LONG = `リリースを出荷する\n${"every requirement is verified ".repeat(300)}LAST_WORD`;
const services = createCompositionRoot({
  noHistory: true, provider: "openai", model: "test-model",
  persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
  capabilities: detectCapabilities({ env: { COLORTERM: "truecolor" }, stdoutIsTTY: true, stdinIsTTY: true, columns: 100, rows: 30 }),
});
const setup = await testRender(createElement(ServicesProvider, { services, children: createElement(App) }), {
  width: 100, height: 30, kittyKeyboard: true, useMouse: true, useThread: false,
});

async function frame(action: () => void | Promise<void> = () => undefined): Promise<string> {
  await act(async () => {
    await action();
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
  await act(async () => { await setup.flush(); });
  return setup.captureCharFrame();
}

async function clickLabel(shown: string, label: string): Promise<void> {
  const lines = shown.split("\n");
  const y = lines.findIndex((line) => line.includes(label));
  assert.ok(y >= 0, `${label} is missing:\n${shown}`);
  await frame(() => setup.mockMouse.click(lines[y]!.indexOf(label) + 1, y));
}

function pagerBody(): string {
  const state = services.overlay.getState();
  assert.ok(state.kind === "pager", `expected the pager, got ${state.kind}`);
  return state.body;
}

try {
  for (const width of [40, 100, 160]) {
    await frame(() => setup.resize(width, 30));
    const paused = await frame(() => {
      services.session.setGoal(LONG);
      services.session.pauseGoal();
    });
    const strip = paused.split("\n").find((line) => line.includes("goal paused"));
    assert.ok(strip, paused);
    assert.match(strip, /…/);
    assert.ok(!paused.includes("LAST_WORD"), paused);
    await clickLabel(paused, "goal paused");
    assert.ok(pagerBody().endsWith(LONG));
    await frame(() => services.overlay.close());

    const cleared = await frame(() => { services.session.clearGoal(); });
    assert.ok(!cleared.includes("goal paused ·"), cleared);
    assert.ok(!cleared.includes("LAST_WORD"), cleared);
    await clickLabel(cleared, "[ view full ]");
    assert.equal(pagerBody(), `Goal cleared: ${LONG}`);
    await frame(() => services.overlay.close());
  }

  const achieved = await frame(() => {
    services.transcript.dispatch({
      type: "goal-updated", id: "goal-achieved", sequence: services.transcript.getState().lastSequence + 1, sessionId: services.session.sessionId,
      turnId: undefined, timestamp: Date.now(),
      payload: { kind: "achieved", objective: "ship", reason: "42 tests pass", turns: 2, durationMs: 1_000, tokens: 10 },
    });
  });
  assert.match(achieved, /Goal achieved · 1s · 2 turns/);
  assert.match(achieved, /42 tests pass/);
  console.log("Native goal view passed");
} finally {
  await act(async () => { services.dispose(); setup.renderer.destroy(); });
}

import assert from "node:assert/strict";
import { act, createElement } from "react";
import { testRender } from "@opentui/react/test-utils";
import { App } from "../../src/tui-v2/app/App.js";
import { ServicesProvider } from "../../src/ui-core/react/providers.js";
import { liveShell } from "../fixtures/live-shell.js";
import "./offline-free-catalog.js";

const { services, manager, active, finish, deliveries, dispose } = await liveShell(120, 36, 1000);
const setup = await testRender(createElement(ServicesProvider, { services, children: createElement(App) }), {
  width: 120, height: 36, useThread: false, useMouse: true, kittyKeyboard: true,
});

try {
  await act(async () => { await active; });
  await act(async () => { await setup.flush(); });
  assert.deepEqual(manager.getRunningJobs().map(job => job.responder), [true]);
  assert.doesNotMatch(setup.captureCharFrame(), /ctrl\+B to background/);
  const state = services.transcript.getState();
  assert.equal(state.foregroundShellItemId, undefined);
  const card = [...state.byId.values()].find(item => item.kind === "tool");
  assert.equal(card?.status, "ok");
  assert.match(card.summary ?? "", /did not finish within 1000 ms/);
  await finish();
  const deadline = Date.now() + 7000;
  while (!deliveries.length && Date.now() < deadline) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
  }
  assert.equal(deliveries.length, 1);
  assert.match(deliveries[0]!, /done/);
  console.log("Native automatic handoff passed");
} finally {
  await act(async () => { setup.renderer.destroy(); await dispose(); });
  await setup.renderer.idle();
}

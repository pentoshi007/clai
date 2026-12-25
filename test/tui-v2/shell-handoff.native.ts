import assert from "node:assert/strict";
import { act, createElement } from "react";
import { testRender } from "@opentui/react/test-utils";
import { App } from "../../src/tui-v2/app/App.js";
import { ServicesProvider } from "../../src/ui-core/react/providers.js";
import { liveShell } from "../fixtures/live-shell.js";
import "./offline-free-catalog.js";

const hint = "ctrl+B to background";
const { services, manager, active, print, finish, deliveries, dispose } = await liveShell(120, 36);
const setup = await testRender(createElement(ServicesProvider, { services, children: createElement(App) }), {
  width: 120, height: 36, useThread: false, useMouse: true, kittyKeyboard: true,
});
const frame = () => setup.captureCharFrame();

async function settle(action: () => unknown): Promise<void> {
  await act(async () => { await action(); });
  await act(async () => { await setup.flush(); });
}

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 7000;
  while (!predicate() && Date.now() < deadline) await settle(() => new Promise(resolve => setTimeout(resolve, 25)));
  assert.ok(predicate(), frame());
}

const ctrl = (key: string) => settle(() => setup.mockInput.pressKey(key, { ctrl: true }));
try {
  await until(() => frame().includes(hint));
  assert.match(frame(), /ctrl\+O.*ctrl\+B to background/);
  assert.equal(frame().split(hint).length, 2);
  await settle(() => services.overlay.openPager("Test", "blocking"));
  await ctrl("b");
  assert.equal(manager.getRunningJobs().length, 0);
  await settle(() => services.overlay.close());
  await print();
  await until(() => frame().includes("live-output"));
  await ctrl("o");
  await until(() => frame().includes("ctrl+O to collapse") && frame().includes(hint));
  await settle(() => setup.resize(44, 36));
  await until(() => frame().includes(hint));
  await settle(() => setup.mockInput.typeText("abc"));
  await ctrl("b");
  assert.equal(manager.getRunningJobs().length, 1, frame());
  await active;
  await until(() => !frame().includes(hint));
  await settle(() => setup.mockInput.typeText("d"));
  assert.ok(frame().includes("abcd"), frame());
  await finish();
  await until(() => deliveries.length === 1);
  assert.match(deliveries[0]!, /done/);
  console.log("Native shell handoff passed");
} finally {
  await act(async () => { setup.renderer.destroy(); await dispose(); });
  await setup.renderer.idle();
}

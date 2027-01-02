import assert from "node:assert/strict";
import { act, createElement } from "react";
import { testRender } from "@opentui/react/test-utils";
import { createCompositionRoot } from "../../src/ui-core/bootstrap/composition-root.js";
import { composerActionPort } from "../../src/ui-core/composer/composer-action-port.js";
import { ServicesProvider } from "../../src/ui-core/react/providers.js";
import { App } from "../../src/tui-v2/app/App.js";
import { heldComposerTurn } from "../fixtures/held-composer-turn.js";
import { mock } from "bun:test";

const catalog = Promise.withResolvers<string[]>();
const listModels = mock(() => catalog.promise);
mock.module("../../src/llm/model-discovery.js", () => ({ listProviderModels: listModels }));
const runTurn = mock(heldComposerTurn.runTurn);
const services = createCompositionRoot({
  noHistory: true, mode: "agent", provider: "opencode-go", model: "test-model", agent: { ...heldComposerTurn, runTurn },
});
const { session } = services;
const setup = await testRender(createElement(ServicesProvider, { services, children: createElement(App) }), {
  width: 80, height: 24, useThread: false, kittyKeyboard: process.argv.includes("--kitty"),
});

async function input(action: () => unknown): Promise<string> {
  await act(async () => { await action(); });
  await act(async () => { await setup.flush(); });
  return setup.captureCharFrame();
}

const active = new Promise<void>(resolve => session.onTurnEnd(() => resolve()));
try {
  await input(() => setup.mockInput.typeText("hold this turn"));
  const initial = await input(() => setup.mockInput.pressEnter());
  assert.equal(listModels.mock.calls.length, 1);
  assert.equal(runTurn.mock.calls.length, 0);
  assert.equal(initial.match(/hold this turn/g)?.length, 1);
  assert.match(initial, /type to steer a message/);
  assert.match(initial, /Tab to queue/);
  const started = await input(() => catalog.resolve([]));
  assert.equal(started.match(/hold this turn/g)?.length, 1);
  await input(() => setup.mockInput.typeText("revise this"));
  await input(() => setup.mockInput.pressEnter());
  await input(() => setup.mockInput.typeText("do this later"));
  const switched = await input(() => setup.mockInput.pressTab());
  assert.match(switched, /Tab to steer/);
  assert.match(switched, /do this later/);
  const queued = await input(() => setup.mockInput.pressEnter());
  assert.match(queued, /type to queue a message/);
  assert.deepEqual(session.queued(), ["revise this", "do this later"]);
  await input(() => setup.mockInput.typeText("/hel"));
  await input(() => setup.mockInput.pressTab());
  assert.equal(session.getState().followUpMode, "queue");
  await input(() => composerActionPort.clear());
  const back = await input(() => setup.mockInput.pressTab());
  assert.match(back, /type to steer a message/);
  assert.equal(session.getState().running, true);
  const idle = await input(async () => { session.abort(); await active; });
  assert.match(idle, /ask anything/);
  assert.doesNotMatch(idle, /Tab to (steer|queue)/);
} finally {
  catalog.resolve([]);
  session.abort();
  if (session.getState().running) await active;
  await act(async () => { services.dispose(); setup.renderer.destroy(); });
  await setup.renderer.idle();
}

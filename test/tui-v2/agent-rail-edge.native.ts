import assert from "node:assert/strict";
import { act, createElement } from "react";
import { testRender } from "@opentui/react/test-utils";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import { createTurnOutcome } from "../../src/agent/turn-outcome.js";
import { createCompositionRoot } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { attachCommandHandlers } from "../../src/ui-core/commands/command-handlers.js";
import { ServicesProvider } from "../../src/ui-core/react/providers.js";
import { App } from "../../src/tui-v2/app/App.js";
import { createSubagentProject } from "../helpers/subagent-project.js";

const HEIGHT = 24;

async function verifyRailEdge(width: number): Promise<void> {
  const project = createSubagentProject();
  const manager = new SubagentManager("rail-edge-parent", {
    worker: (input) => new Promise<string>((resolve) => {
      input.signal.addEventListener("abort", () => resolve("stopped"), { once: true });
    }),
  });
  const services = createCompositionRoot({
    noHistory: true,
    provider: "openai",
    model: "test-model",
    agent: { async runTurn() { return createTurnOutcome({ status: "succeeded", answer: "done", steps: 0, remainingCriteria: [] }); } },
    persistence: {
      async saveSession() {},
      async loadPlan() { return undefined; },
      async savePlan() {},
      async deletePlan() {},
    },
    capabilities: detectCapabilities({
      env: { COLORTERM: "truecolor" }, stdoutIsTTY: true, stdinIsTTY: true, columns: width, rows: HEIGHT,
    }),
  });
  const notifySession = (): void => { (Reflect.get(services.session, "notifyState") as () => void).call(services.session); };
  Object.defineProperty(services.session, "subagents", { get: () => manager });
  manager.setEnabled(true);
  manager.subscribe(notifySession);
  notifySession();
  attachCommandHandlers(services);

  const node = createElement(ServicesProvider, { services, children: createElement(App) });
  const setup = await testRender(node, { width, height: HEIGHT, useThread: false });
  const settle = async (action: () => unknown = () => undefined): Promise<string> => {
    await act(async () => {
      await action();
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    await setup.flush();
    return setup.captureCharFrame();
  };
  const lastColumn = (frame: string): readonly string[] => frame.split("\n").map((line) => line.padEnd(width).at(width - 1) ?? "");

  try {
    const original = await settle();
    assert.doesNotMatch(original, /✖/, "the rail stays hidden while main is the only tab");
    let id = "";
    const docked = await settle(() => {
      ({ id } = manager.start({ title: "Edge", prompt: "check the right edge", cwd: project.cwd, provider: "openai", model: "test" }));
    });
    assert.match(docked, /✖/);
    assert.ok(lastColumn(docked).includes("─"), `tab separators should reach column ${width}\n${docked}`);
    assert.deepEqual(lastColumn(docked).filter((glyph) => /[│┤┘]/.test(glyph)), [], `no border column before the screen edge\n${docked}`);
    const restored = await settle(() => services.agents.close(id));
    assert.equal(restored, original);
    assert.equal(manager.get(id)?.status, "running");
  } finally {
    await act(async () => {
      manager.dispose();
      services.dispose();
      setup.renderer.destroy();
    });
    await setup.renderer.idle();
    project.dispose();
  }
}

for (const width of [60, 120]) await verifyRailEdge(width);
console.log("Native agent rail edge passed");

import assert from "node:assert/strict";
import { act, createElement } from "react";
import { testRender } from "@opentui/react/test-utils";
import { App } from "../../src/tui-v2/app/App.js";
import { createCompositionRoot } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { TOAST_ENTER_MS } from "../../src/ui-core/controllers/toast-controller.js";
import { ServicesProvider } from "../../src/ui-core/react/providers.js";

const LONG = `START ${"a long explanation of the failure ".repeat(30)}LAST_WORD`;
const services = createCompositionRoot({
  noHistory: true, provider: "openai", model: "test-model",
  persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
  capabilities: detectCapabilities({ env: { COLORTERM: "truecolor" }, stdoutIsTTY: true, stdinIsTTY: true, columns: 100, rows: 30 }),
});
const setup = await testRender(createElement(ServicesProvider, { services, children: createElement(App) }), {
  width: 100, height: 30, kittyKeyboard: true, useMouse: true, useThread: false,
});

async function frame(action: () => void | Promise<void> = () => undefined, settleMs = TOAST_ENTER_MS + 80): Promise<string> {
  await act(async () => {
    await action();
    await new Promise((resolve) => setTimeout(resolve, settleMs));
  });
  await act(async () => { await setup.flush(); });
  return setup.captureCharFrame();
}

async function clickLabel(shown: string, label: string): Promise<string> {
  const lines = shown.split("\n");
  const y = lines.findIndex((line) => line.includes(label));
  assert.ok(y >= 0, `${label} is missing:\n${shown}`);
  return frame(() => setup.mockMouse.click(lines[y]!.indexOf(label) + 1, y));
}

function assertPager(): void {
  const state = services.overlay.getState();
  assert.ok(state.kind === "pager", `expected the pager, got ${state.kind}`);
  assert.equal(state.body, LONG);
}

try {
  for (const width of [40, 100, 160]) {
    await frame(() => setup.resize(width, 30));
    const toast = await frame(() => services.session.notice("warn", LONG));
    assert.ok(!toast.includes("LAST_WORD"), toast);
    await clickLabel(toast, "[ view full · F2 ]");
    assertPager();
    assert.equal(services.toast.getToasts().length, 0);
    await frame(() => services.overlay.close());

    const chosen: string[] = [];
    const menu = await frame(() => {
      services.overlay.openPicker({
        title: "Servers", twoLine: true, descriptionLines: 3, searchDescription: true,
        options: [
          { value: "a", label: "alpha", description: "short" },
          { value: "b", label: "beta", description: LONG },
          { value: "c", label: "gamma", description: "short too" },
        ],
      }, (value) => { chosen.push(value); });
    });
    assert.ok(!menu.includes("LAST_WORD"), menu);
    assert.match(menu, /gamma/);
    const filtered = await frame(() => setup.mockInput.typeText("be"));
    await clickLabel(filtered, "[ view full ]");
    assertPager();
    assert.deepEqual(chosen, []);
    const restored = await frame(() => services.overlay.close());
    assert.match(restored, /filter: be/);
    assert.match(restored, /❯ beta/);
    await frame(() => setup.mockInput.pressKey("F2"));
    assertPager();
    await frame(() => services.overlay.close());

    const compact = await frame(() => services.session.notice("warn", LONG));
    await clickLabel(compact.split("\n").slice(0, 1).join("\n"), "[ view full ]");
    assertPager();
    await frame(() => { services.overlay.close(); services.overlay.close(); });
  }

  const short = await frame(() => services.session.notice("warn", "short message"));
  assert.match(short, /short message/);
  assert.doesNotMatch(short, /view full/);
  await frame(() => { services.session.notice("warn", LONG); services.toast.clear(); });
  await frame(() => setup.mockInput.pressKey("F2"));
  assertPager();
  console.log("Native view full buttons passed");
} finally {
  await act(async () => { services.dispose(); setup.renderer.destroy(); });
}

import assert from "node:assert/strict";
import { act, createElement } from "react";
import { testRender } from "@opentui/react/test-utils";
import { App } from "../../src/tui-v2/app/App.js";
import { ServicesProvider } from "../../src/ui-core/react/providers.js";
import { createCompositionRoot } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { createInMemoryClipboardPort } from "../../src/app/adapters/in-memory-clipboard-adapter.js";
import { copyTabs, PAGER_MARKDOWN, SHELL_BLOCK, TEXT_BLOCK } from "../fixtures/pager-code-blocks.js";

for (const width of [60, 100]) {
  const clipboard = createInMemoryClipboardPort();
  const services = createCompositionRoot({
    noHistory: true,
    clipboard,
    persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
    capabilities: detectCapabilities({ env: { COLORTERM: "truecolor" }, stdoutIsTTY: true, stdinIsTTY: true, columns: width, rows: 24 }),
  });
  const setup = await testRender(createElement(ServicesProvider, { services, children: createElement(App) }), { width, height: 24, useThread: false, useMouse: true });
  const frame = async (action: () => unknown = () => undefined): Promise<string[]> => {
    await act(async () => { await action(); await setup.flush(); });
    return setup.captureCharFrame().split("\n");
  };
  const copied = async (): Promise<string | undefined> => {
    await act(async () => { await setup.waitFor(() => clipboard.lastText !== ""); });
    return clipboard.lastText;
  };
  const until = async (ready: (rows: string[]) => boolean, action: () => unknown): Promise<string[]> => {
    await act(async () => { await action(); });
    await act(async () => { await setup.waitForFrame((text) => ready(text.split("\n"))); });
    return setup.captureCharFrame().split("\n");
  };
  const hasTabs = (rows: string[]): boolean => copyTabs(rows).length > 0;
  const shows = (text: string) => (rows: string[]): boolean => rows.some((row) => row.includes(text));
  try {
    let rows = await until(hasTabs, () => services.overlay.openPager("Notes", PAGER_MARKDOWN, undefined, undefined, "force"));
    const first = copyTabs(rows)[0];
    assert.ok(first, rows.join("\n"));
    await clipboard.writeText("");
    await frame(() => setup.mockMouse.click(first.column, first.row));
    assert.equal(await copied(), TEXT_BLOCK, "the text fence copies its exact source");
    assert.equal(setup.renderer.hasSelection, false, "the copy click leaves no native selection");

    await clipboard.writeText("unchanged");
    await frame(() => setup.mockMouse.click(rows[first.row]!.indexOf("text"), first.row));
    assert.equal(clipboard.lastText, "unchanged", "the fence label is not a copy control");

    rows = await until(shows("Outro paragraph."), () => setup.mockInput.pressKey("\x1b[F"));
    const last = copyTabs(rows).at(-1);
    assert.ok(last, rows.join("\n"));
    await clipboard.writeText("");
    await frame(() => setup.mockMouse.click(last.column, last.row));
    assert.equal(await copied(), SHELL_BLOCK, "a block reached by scrolling copies its exact source");

    rows = await until(shows("```text"), () => setup.mockInput.pressKey("r"));
    assert.deepEqual(copyTabs(rows), [], "raw pages have no copy tabs");
    rows = await until(hasTabs, () => setup.mockInput.pressKey("f"));
    assert.ok(copyTabs(rows).length > 0, "formatted pages restore copy tabs");

    await frame(() => services.overlay.close());
    rows = await until(shows("```bash"), () => services.overlay.openPager("Plain", PAGER_MARKDOWN, undefined, undefined, "plain"));
    assert.deepEqual(copyTabs(rows), [], "plain pagers have no copy tabs");
  } finally {
    await act(async () => {
      services.dispose();
      setup.renderer.destroy();
    });
    await setup.renderer.idle();
  }
}
console.log("Native pager code block copy passed at 60/100 columns");

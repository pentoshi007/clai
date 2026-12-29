import { createElement } from "react";
import { render } from "ink-testing-library";
import { expect, it, vi } from "vitest";
import { ClassicApp } from "../../src/classic/app/ClassicApp.js";
import { createClassicAppWiring } from "../../src/classic/app/app-wiring.js";
import { RawDecoder } from "../../src/classic/input/raw-decoder.js";
import { stripAnsi } from "../../src/classic/render/measure.js";
import { ServicesProvider } from "../../src/ui-core/react/providers.js";
import { liveShell } from "../fixtures/live-shell.js";

const hint = "ctrl+B to background";
const wait = { timeout: 7000, interval: 25 };

it.each([120, 44])("routes Ctrl+B only for a live Classic shell at %i columns", async columns => {
  const rows = 35;
  const { services, manager, active, print, finish, deliveries, dispose } = await liveShell(columns, rows);
  const wiring = createClassicAppWiring({ services, mouse: false, resizeSource: { columns, rows, on() {}, off() {} } });
  const app = createElement<{ wiring: typeof wiring }>(ClassicApp, { wiring });
  const ui = render(createElement(ServicesProvider, { services, children: app }));
  const frame = () => stripAnsi(ui.lastFrame() ?? "");
  const key = (byte: string) => {
    for (const event of new RawDecoder({ mouse: false }).push(byte)) wiring.router.handle(event);
  };
  try {
    await vi.waitFor(() => expect(frame()).toContain(hint), wait);
    expect(frame().match(/ctrl\+B to background/g)).toHaveLength(1);
    if (columns === 120) expect(frame()).toMatch(/ctrl\+O.*ctrl\+B to background/);
    services.overlay.openPager("Test", "blocking");
    key("\x02");
    expect(manager.getRunningJobs()).toHaveLength(0);
    services.overlay.close();
    await print();
    await vi.waitFor(() => expect(frame()).toContain("live-output"), wait);
    key("\x0f");
    await vi.waitFor(() => expect(frame()).toContain(hint), wait);
    wiring.composer.setText("abc");
    key("\x02");
    expect(wiring.composer.getSnapshot().state.cursor).toBe(3);
    expect(manager.getRunningJobs()).toHaveLength(1);
    await active;
    await vi.waitFor(() => expect(frame()).not.toContain(hint), wait);
    key("\x02");
    expect(wiring.composer.getSnapshot().state.cursor).toBe(2);
    await finish();
    await vi.waitFor(() => expect(deliveries).toHaveLength(1), wait);
    expect(deliveries[0]).toContain("done");
  } finally {
    ui.unmount();
    wiring.dispose();
    await dispose();
  }
}, 25000);

it("clears the Classic foreground action and delivers one result after an automatic handoff", async () => {
  const columns = 120, rows = 35;
  const { services, manager, active, finish, deliveries, dispose } = await liveShell(columns, rows, 1000);
  const wiring = createClassicAppWiring({ services, mouse: false, resizeSource: { columns, rows, on() {}, off() {} } });
  const app = createElement<{ wiring: typeof wiring }>(ClassicApp, { wiring });
  const ui = render(createElement(ServicesProvider, { services, children: app }));
  try {
    await active;
    expect(manager.getRunningJobs()).toMatchObject([{ responder: true }]);
    await vi.waitFor(() => expect(stripAnsi(ui.lastFrame() ?? "")).not.toContain(hint), wait);
    const items = [...services.transcript.getState().byId.values()];
    expect(items.find(item => item.kind === "tool")).toMatchObject({
      status: "ok", summary: expect.stringContaining("did not finish within 1000 ms"),
    });
    expect(services.transcript.getState().foregroundShellItemId).toBeUndefined();
    await finish();
    await vi.waitFor(() => expect(deliveries).toHaveLength(1), wait);
    expect(deliveries[0]).toContain("done");
  } finally {
    ui.unmount();
    wiring.dispose();
    await dispose();
  }
}, 15000);

import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { render } from "ink-testing-library";
import { ClassicApp } from "../../../src/classic/app/ClassicApp.js";
import type { MouseEvent } from "../../../src/classic/input/key-event.js";
import { ServicesProvider } from "../../../src/ui-core/react/providers.js";
import type { PickerRequest } from "../../../src/ui-core/controllers/overlay-controller.js";
import { createHarness, type Harness } from "./harness.js";

const LONG = `START ${"a long explanation of the failure ".repeat(30)}LAST_WORD`;
let h: Harness | undefined;
let ui: ReturnType<typeof render> | undefined;
afterEach(() => { ui?.unmount(); ui?.cleanup(); ui = undefined; h?.dispose(); h = undefined; });

function start(columns: number, rows = 30): void {
  h = createHarness({ columns, rows });
  ui = render(createElement(ServicesProvider, { services: h.services, children: createElement(ClassicApp, { wiring: h.wiring }) }));
}

function press(x: number, y: number): MouseEvent {
  return { button: "left", x, y, release: false, drag: false, scroll: undefined, ctrl: false, alt: false, shift: false };
}

async function clickLabel(label: string): Promise<void> {
  const cell = await vi.waitFor(() => {
    const lines = ui!.lastFrame()!.split("\n");
    const y = lines.findIndex((line) => line.includes(label));
    expect(y).toBeGreaterThanOrEqual(0);
    expect(h!.wiring.viewFullHitRegions.some((region) => region.top === y)).toBe(true);
    return { x: lines[y]!.indexOf(label) + 1, y };
  });
  h!.wiring.handleMouse(press(cell.x, cell.y));
}

function pagerBody(): string {
  const state = h!.services.overlay.getState();
  if (state.kind !== "pager") throw new Error(`Expected the pager, got ${state.kind}`);
  return state.body;
}

const request: PickerRequest = {
  title: "Servers", twoLine: true, descriptionLines: 3, searchDescription: true,
  options: [
    { value: "a", label: "alpha", description: "short" },
    { value: "b", label: "beta", description: LONG },
    { value: "c", label: "gamma", description: "short too" },
  ],
};

describe("Classic view full buttons", () => {
  it.each([[60, "[ view full · F2 ]"], [100, "[ view full · F2 ]"], [34, "[ view full ]"]])("opens a long message from its button at %i columns", async (columns, label) => {
    start(columns);
    h!.services.session.notice("warn", LONG);
    await clickLabel(label);
    expect(pagerBody()).toBe(LONG);
    expect(h!.services.toast.getToasts()).toEqual([]);
  });

  it("offers no button for a message that fits", async () => {
    start(100);
    h!.services.session.notice("warn", "short message");
    await vi.waitFor(() => expect(ui!.lastFrame()).toContain("short message"));
    expect(ui!.lastFrame()).not.toContain("view full");
    expect(h!.wiring.viewFullHitRegions).toEqual([]);
  });

  it("reopens the last message with F2 after it has disappeared", () => {
    start(100);
    h!.services.session.notice("warn", LONG);
    h!.services.toast.show("Closed · Esc", { durationMs: 1200 });
    h!.services.toast.clear();
    h!.wiring.handleData("\x1bOQ");
    expect(pagerBody()).toBe(LONG);
  });

  it.each([40, 100, 160])("shortens a long description and returns to the same row at %i columns", async (columns) => {
    start(columns);
    const chosen: string[] = [];
    h!.services.overlay.openPicker(request, (value) => chosen.push(value));
    h!.wiring.handleData("e");
    await vi.waitFor(() => expect(ui!.lastFrame()).toMatch(/filter.*e/));
    expect(ui!.lastFrame()).not.toContain("LAST_WORD");
    await clickLabel("[ view full ]");
    expect(pagerBody()).toBe(LONG);
    expect(chosen).toEqual([]);
    h!.services.overlay.close();
    expect(h!.wiring.panels.getSnapshot().picker).toMatchObject({ query: "e", cursor: 0 });
    h!.wiring.handleData("\x1bOQ");
    expect(pagerBody()).toBe(LONG);
  });

  it("keeps descriptions whole in menus that do not ask for short ones", async () => {
    start(100, 40);
    h!.services.overlay.openPicker({ ...request, descriptionLines: undefined }, () => undefined);
    await vi.waitFor(() => expect(ui!.lastFrame()).toContain("LAST_WORD"));
    expect(ui!.lastFrame()).not.toContain("view full");
  });
});

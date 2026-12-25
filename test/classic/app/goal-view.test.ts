import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { render } from "ink-testing-library";
import { ClassicApp } from "../../../src/classic/app/ClassicApp.js";
import type { MouseEvent } from "../../../src/classic/input/key-event.js";
import { ServicesProvider } from "../../../src/ui-core/react/providers.js";
import { createHarness, type Harness } from "./harness.js";

const LONG = `ship the release\n${"every requirement is verified ".repeat(300)}LAST_WORD`;
let h: Harness | undefined;
let ui: ReturnType<typeof render> | undefined;
afterEach(() => { ui?.unmount(); ui?.cleanup(); ui = undefined; h?.dispose(); h = undefined; });

function start(columns: number): void {
  h = createHarness({ columns, rows: 30 });
  h.services.session.goalReport = () => ({ objective: LONG, status: "paused", durationMs: 1_000, turns: 1, tokens: 10 });
  ui = render(createElement(ServicesProvider, { services: h.services, children: createElement(ClassicApp, { wiring: h.wiring }) }));
}

function press(x: number, y: number): MouseEvent {
  return { button: "left", x, y, release: false, drag: false, scroll: undefined, ctrl: false, alt: false, shift: false };
}

async function clickLabel(label: string): Promise<void> {
  await vi.waitFor(() => {
    const lines = ui!.lastFrame()!.split("\n");
    const y = lines.findIndex((line) => line.includes(label));
    expect(y, ui!.lastFrame()).toBeGreaterThanOrEqual(0);
    h!.wiring.handleMouse(press(lines[y]!.indexOf(label) + 1, y));
    expect(h!.services.overlay.getState().kind).toBe("pager");
  });
}

function pagerBody(): string {
  const state = h!.services.overlay.getState();
  if (state.kind !== "pager") throw new Error(`Expected the pager, got ${state.kind}`);
  return state.body;
}

describe("Classic goal view", () => {
  it.each([48, 100])("opens the goal status from its strip at %i columns", async (columns) => {
    start(columns);
    h!.services.session.setMode("plan");
    h!.services.session.setGoal(LONG);
    h!.services.session.pauseGoal();
    await clickLabel("goal paused");
    expect(pagerBody()).toContain(LONG);
  });

  it("shortens a long goal notice and opens the complete condition", async () => {
    start(100);
    h!.services.session.setMode("plan");
    h!.services.session.setGoal(LONG);
    h!.services.session.clearGoal();
    await vi.waitFor(() => expect(ui!.lastFrame()).toContain("Goal cleared: ship the release"));
    expect(ui!.lastFrame()).not.toContain("LAST_WORD");
    await clickLabel("[ view full ]");
    expect(pagerBody()).toBe(`Goal cleared: ${LONG}`);
  });
});

import { createElement } from "react";
import { render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClassicApp } from "../../../src/classic/app/ClassicApp.js";
import { ServicesProvider } from "../../../src/ui-core/react/providers.js";
import type { ArtifactPagerSource, PagerContextUsage } from "../../../src/ui-core/rendering/artifact-pager-source.js";
import { CONTEXT_EDIT_ICON } from "../../../src/ui-core/rendering/context-limit.js";
import type { MouseEvent } from "../../../src/classic/input/key-event.js";
import { createHarness, type Harness } from "./harness.js";

let harness: Harness | undefined;
let view: ReturnType<typeof render> | undefined;

afterEach(() => {
  view?.unmount();
  harness?.dispose();
  harness = undefined;
  view = undefined;
});

function press(x: number, y: number): MouseEvent {
  return { x, y, button: "left", release: false, drag: false, scroll: undefined, ctrl: false, alt: false, shift: false };
}

function subagentSource(): { source: ArtifactPagerSource; set: ReturnType<typeof vi.fn> } {
  let usage: PagerContextUsage = { tokens: 12_000, limit: 128_000, custom: false };
  const set = vi.fn((limit: number | undefined) => {
    usage = { ...usage, limit: limit ?? 128_000, custom: limit !== undefined };
  });
  const body = "subagent activity";
  const page = { body, offset: 0, nextOffset: body.length, totalBytes: body.length, pageNumber: 1, pageCount: 1 };
  return {
    set,
    source: {
      path: "memory://subagent/child-1",
      pageBytes: 4096,
      readPage: async () => page,
      search: async () => undefined,
      readAll: async () => body,
      dispose: () => undefined,
      contextLimit: { usage: () => usage, set },
    },
  };
}

async function mount() {
  harness = createHarness({ columns: 100, rows: 30 });
  const h = harness;
  const { source, set } = subagentSource();
  view = render(createElement(ServicesProvider, { services: h.services, children: createElement(ClassicApp, { wiring: h.wiring }) }));
  h.services.overlay.openPager("Subagent · Investigate", "subagent activity", source);
  await vi.waitFor(() => expect(view!.lastFrame()).toContain(`${CONTEXT_EDIT_ICON} 12k/128k`));
  return { h, set };
}

function chipCell(frame: string): { x: number; y: number } {
  const rows = frame.split("\n").map((row) => row.replace(/\x1b\[[0-9;]*m/g, ""));
  const y = rows.findIndex((row) => row.includes(`${CONTEXT_EDIT_ICON} 12k/128k`));
  return { x: [...rows[y]!].indexOf(CONTEXT_EDIT_ICON), y };
}

describe("classic subagent pager context limit", () => {
  it("opens the editor when the rendered chip is clicked and saves for that subagent", async () => {
    const { h, set } = await mount();
    const { x, y } = chipCell(view!.lastFrame()!);
    h.wiring.handleMouse(press(x + 3, y));
    await vi.waitFor(() => expect(view!.lastFrame()).toContain("ctx limit 128000"));
    for (let i = 0; i < 6; i += 1) h.wiring.handleData("\x7f");
    h.wiring.handleData("64k");
    await vi.waitFor(() => expect(view!.lastFrame()).toContain("ctx limit 64k"));
    h.wiring.handleData("\r");
    await vi.waitFor(() => expect(set).toHaveBeenCalledWith(64_000));
    await vi.waitFor(() => expect(view!.lastFrame()).toContain("12k/64k"));
    expect(h.services.overlay.getState().kind).toBe("pager");
  });

  it("opens from ctrl+L, keeps q as input, and cancels with esc without closing the pager", async () => {
    const { h, set } = await mount();
    h.wiring.handleData("\x0c");
    await vi.waitFor(() => expect(view!.lastFrame()).toContain("ctx limit 128000"));
    h.wiring.handleData("q");
    expect(h.services.overlay.getState().kind).toBe("pager");
    h.wiring.handleData("\x1b");
    await vi.waitFor(() => expect(view!.lastFrame()).not.toContain("ctx limit"));
    expect(h.services.overlay.getState().kind).toBe("pager");
    expect(set).not.toHaveBeenCalled();
  });

  it("resets to the model default when saved empty", async () => {
    const { h, set } = await mount();
    h.wiring.handleData("\x0c");
    await vi.waitFor(() => expect(view!.lastFrame()).toContain("ctx limit 128000"));
    h.wiring.handleData("\x15");
    h.wiring.handleData("\r");
    await vi.waitFor(() => expect(set).toHaveBeenCalledWith(undefined));
  });
});

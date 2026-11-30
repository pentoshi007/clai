import { describe, expect, it, vi } from "vitest";
import type { PickerRequest } from "../../../src/ui-core/controllers/overlay-controller.js";
import { panelFrameRows } from "../../../src/classic/panels/panel-frame.js";
import {
  pickerInitialState,
  pickerKey,
  pickerView,
  pickerWheel,
} from "../../../src/classic/panels/picker-panel.js";
import { createHarness, ink, rowsOf } from "./harness.js";
import { renderColumns } from "../../../src/ui-core/rendering/text-width.js";

const MODELS: PickerRequest = {
  title: "Select model",
  options: [
    { value: "kimi-k2-thinking", label: "kimi-k2-thinking", description: "nvidia · 128k" },
    { value: "kimi-k2-instruct", label: "kimi-k2-instruct", description: "nvidia · 128k" },
    { value: "gpt-oss-20b", label: "gpt-oss-20b", description: "openrouter", active: true },
  ],
};

function render(request: PickerRequest, state = pickerInitialState(request), columns = 80) {
  const view = pickerView({ ink, columns, rows: 8, request, state });
  return { view, rows: rowsOf(panelFrameRows(view.frame).rows) };
}

describe("picker panel rows", () => {
  it("renders the Qoder inference URL and preserves provider selection", () => {
    const request: PickerRequest = {
      title: "Providers",
      searchDescription: false,
      options: [{ value: "qoder", label: "Qoder", description: "(https://api1.qoder.sh)" }],
    };
    for (const columns of [80, 120]) {
      expect(render(request, pickerInitialState(request), columns).rows.join("\n")).toContain("https://api1.qoder.sh");
    }
    expect(pickerKey({ request, state: pickerInitialState(request), chord: "enter", rows: 8 }).effects)
      .toContainEqual({ kind: "picker-select", value: "qoder" });
  });

  it("starts on the active option and titles the frame", () => {
    const { view, rows } = render(MODELS);
    expect(view.frame.title).toBe("Select model");
    expect(view.frame.counter).toBe("3/3");
    expect(rows[0]).toContain("Select model");
    expect(rows[3]).toContain("❯ gpt-oss-20b");
    expect(rows[3]).toContain("current");
  });

  it("shows the filter row only after the user types", () => {
    expect(render(MODELS).rows.some((row) => row.includes("filter:"))).toBe(false);
    const typed = pickerKey({ request: MODELS, state: pickerInitialState(MODELS), chord: "k", text: "k", rows: 8 });
    expect(typed.handled).toBe(true);
    const { rows } = render(MODELS, typed.state);
    expect(rows[1]).toContain("filter: k");
  });

  it("reuses the shared matcher and reports an empty result", () => {
    const state = { query: "zzzz", cursor: 0, top: 0 };
    const { view, rows } = render(MODELS, state);
    expect(view.count).toBe(0);
    expect(view.frame.counter).toBeUndefined();
    expect(rows.some((row) => row.includes("no matches"))).toBe(true);
    expect(rows[rows.length - 1]).toContain("esc cancel");
  });

  it("retains descriptions below 68 columns", () => {
    expect(render(MODELS, pickerInitialState(MODELS), 80).rows[1]).toContain("nvidia");
    expect(render(MODELS, pickerInitialState(MODELS), 44).rows[1]).toContain("nvidia");
  });

  it("puts the description on its own row for twoLine requests", () => {
    const request: PickerRequest = { ...MODELS, twoLine: true };
    const { rows } = render(request, { query: "", cursor: 0, top: 0 });
    expect(rows[1]).toContain("kimi-k2-thinking");
    expect(rows[2]).toContain("nvidia · 128k");
    expect(rows[2]).not.toContain("kimi");
  });

  it("keeps the active row visible when the list is longer than the body", () => {
    const request: PickerRequest = {
      title: "Big",
      options: Array.from({ length: 40 }, (_, index) => ({
        value: `v${index}`,
        label: `option-${index}`,
      })),
    };
    let state = pickerInitialState(request);
    for (let i = 0; i < 30; i += 1) {
      state = pickerKey({ request, state, chord: "down", rows: 8 }).state;
    }
    const { view, rows } = render(request, state);
    expect(view.frame.counter).toBe("31/40");
    expect(rows.some((row) => row.includes("❯ option-30"))).toBe(true);
  });

  it("appends the row-action hint", () => {
    const request: PickerRequest = {
      ...MODELS,
      historyStyle: true,
      rowAction: { chord: "ctrl+d", hint: "ctrl+D delete" },
    };
    const { rows } = render(request);
    expect(rows[rows.length - 1]).toContain("ctrl+D delete");
    expect(rows[rows.length - 1]).toContain("⏎ resume");
  });
});

describe("picker panel keys", () => {
  it.each([[32, 10], [16, 5], [8, 4], [1, 1]])("scrolls every character of a tall option at %i by %i", (columns, height) => {
    const label = `command --include=${"very-long-path/".repeat(8)} --complete`;
    const description = "A complete description without any clipping. ".repeat(8) + "FINAL";
    const request: PickerRequest = { title: "Pick", twoLine: true, options: [{ value: "long", label, description }] };
    let state = pickerInitialState(request);
    let seen = "";
    for (let i = 0; i < 700; i++) {
      const view = pickerView({ ink, columns, rows: height, request, state });
      const rows = rowsOf(panelFrameRows(view.frame).rows);
      expect(rows.length).toBeLessThanOrEqual(height);
      for (const row of rows) expect(renderColumns(row)).toBeLessThanOrEqual(columns);
      seen += view.frame.body.join("").replace(/\s/g, "");
      const next = pickerKey({ request, state, chord: "right", columns, rows: height }).state;
      if (next.top === state.top) break;
      state = next;
    }
    expect(seen).not.toContain("…");
    expect(seen).toContain(columns === 1 ? "L" : "FINAL".slice(-Math.max(1, columns - 6)));
    expect(state.top).toBeGreaterThan(0);
    expect(pickerKey({ request, state, chord: "enter", columns, rows: height }).effects).toEqual([{ kind: "picker-select", value: "long" }]);
  });

  it("selects through the overlay controller", () => {
    const harness = createHarness();
    const onSelect = vi.fn();
    harness.overlay.openPicker(MODELS, onSelect);
    expect(harness.press("down")).toBe(true);
    expect(harness.press("enter")).toBe(true);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("dispatches the row action through actOnPickerRow", () => {
    const harness = createHarness();
    const onRowAction = vi.fn();
    harness.overlay.openPicker(
      { ...MODELS, rowAction: { chord: "ctrl+d", hint: "ctrl+D delete" } },
      vi.fn(),
      onRowAction,
    );
    expect(harness.press("ctrl+d")).toBe(true);
    expect(onRowAction).toHaveBeenCalledWith("gpt-oss-20b");
  });

  it("edits the filter with backspace and ctrl+u", () => {
    const harness = createHarness();
    harness.overlay.openPicker(MODELS, vi.fn());
    harness.press("k", "k");
    harness.press("i", "i");
    expect(harness.panels.getSnapshot().picker.query).toBe("ki");
    harness.press("backspace");
    expect(harness.panels.getSnapshot().picker.query).toBe("k");
    harness.press("ctrl+u");
    expect(harness.panels.getSnapshot().picker.query).toBe("");
  });

  it("leaves unknown chords to the router", () => {
    const harness = createHarness();
    harness.overlay.openPicker(MODELS, vi.fn());
    expect(harness.press("ctrl+g")).toBe(false);
  });
});

describe("picker adjustment controls", () => {
  const request: PickerRequest = { ...MODELS, adjustment: { hint: "left/right adjust" } };

  it("moves forward and backward with Tab without changing the filter", () => {
    const state = { query: "", cursor: 0, top: 0 };
    const next = pickerKey({ request, state, chord: "tab", rows: 8 });
    expect(next.state.cursor).toBe(1);
    expect(next.state.query).toBe("");
    expect(pickerKey({ request, state: next.state, chord: "shift+tab", rows: 8 }).state.cursor).toBe(0);
    expect(pickerKey({ request, state, chord: "shift+tab", rows: 8 }).state.cursor).toBe(2);
  });

  it.each([["left", -1], ["right", 1]] as const)("adjusts the focused row with %s", (chord, direction) => {
    const result = pickerKey({ request, state: pickerInitialState(request), chord, rows: 8 });
    expect(result.effects).toEqual([{ kind: "picker-adjust", value: "gpt-oss-20b", direction }]);
    expect(result.state.cursor).toBe(2);
  });

  it("does not adjust when there are no matches", () => {
    expect(pickerKey({ request, state: { query: "missing", cursor: 0, top: 0 }, chord: "right", rows: 8 }).effects).toEqual([]);
  });

  it("routes adjustments through the overlay", () => {
    const harness = createHarness();
    const adjust = vi.fn();
    harness.overlay.openPicker(request, vi.fn(), undefined, adjust);
    harness.press("right");
    expect(adjust).toHaveBeenCalledWith("gpt-oss-20b", 1);
    harness.press("left");
    expect(adjust).toHaveBeenCalledWith("gpt-oss-20b", -1);
    harness.panels.dispose();
  });
});

describe("picker selection window", () => {
  const history: PickerRequest = {
    title: "History",
    historyStyle: true,
    options: Array.from({ length: 20 }, (_, index) => ({ value: `s${index}`, label: `session ${index}`, description: `prompt ${index}` })),
  };
  const rows = 14;
  const press = (state: ReturnType<typeof pickerInitialState>, chord: string) =>
    pickerKey({ request: history, state, chord, rows, columns: 80 }).state;

  it("moves the highlight through a still window and scrolls only past its edge", () => {
    let state = pickerInitialState(history);
    const first = press(state, "down");
    expect(first).toMatchObject({ cursor: 1, top: 0 });
    state = first;
    let scrolledAt = -1;
    for (let step = 2; step < 20 && scrolledAt < 0; step += 1) {
      state = press(state, "down");
      if (state.top > 0) scrolledAt = step;
    }
    expect(scrolledAt).toBeGreaterThan(2);
    const top = state.top;
    const back = press(state, "up");
    expect(back.top).toBe(top);
    expect(back.cursor).toBe(state.cursor - 1);
  });

  const wheel = (state: ReturnType<typeof pickerInitialState>, delta: number) =>
    pickerWheel({ request: history, state, rows, columns: 80, delta });
  const view = (state: ReturnType<typeof pickerInitialState>) =>
    pickerView({ ink, columns: 80, rows, request: history, state });
  const selectedRow = (state: ReturnType<typeof pickerInitialState>) =>
    view(state).frame.body.findIndex((row) => row.includes("❯"));

  it("scrolls the list under the wheel without moving or wrapping the selection", () => {
    let state = press(press(pickerInitialState(history), "down"), "down");
    const start = selectedRow(state);
    state = wheel(state, 2);
    expect(state.cursor).toBe(2);
    expect(view(state).top).toBe(2);
    expect(selectedRow(state)).toBe(start - 2);
    state = wheel(state, 6);
    expect(selectedRow(state)).toBe(-1);
    state = wheel(state, -8);
    expect(selectedRow(state)).toBe(start);
    state = pickerInitialState(history);
    for (let tick = 0; tick < 100; tick += 1) state = wheel(state, 3);
    expect(state.cursor).toBe(0);
    const bottom = view(state).top;
    expect(wheel(state, 3)).toBe(state);
    expect(view(wheel(state, -100)).top).toBe(0);
    expect(bottom).toBeGreaterThan(0);
  });

  it("stops at the newest and oldest history entries instead of wrapping", () => {
    const newest = pickerInitialState(history);
    expect(press(newest, "up").cursor).toBe(0);
    expect(press(newest, "shift+tab").cursor).toBe(0);
    const oldest = press(newest, "end");
    expect(oldest.cursor).toBe(19);
    expect(press(oldest, "down").cursor).toBe(19);
    expect(press(oldest, "tab").cursor).toBe(19);
  });

  it("keeps wrapping for ordinary pickers", () => {
    const state = pickerInitialState(MODELS);
    expect(pickerKey({ request: MODELS, state: { ...state, cursor: 0 }, chord: "up", rows: 8 }).state.cursor).toBe(2);
    expect(pickerKey({ request: MODELS, state: { ...state, cursor: 2 }, chord: "down", rows: 8 }).state.cursor).toBe(0);
  });

  it("brings a scrolled-away selection back into view on the next arrow key", () => {
    let state = pickerInitialState(history);
    for (let tick = 0; tick < 10; tick += 1) state = wheel(state, 3);
    state = press(state, "down");
    expect(state.cursor).toBe(1);
    expect(selectedRow(state)).toBeGreaterThanOrEqual(0);
  });
});

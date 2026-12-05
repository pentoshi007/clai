import { describe, expect, it } from "vitest";
import { panelFrameRows } from "../../../src/classic/panels/panel-frame.js";
import {
  scopeInitialState,
  scopeKey,
  scopeView,
  type ScopePanelState,
} from "../../../src/classic/panels/scope-panel.js";
import { createHarness, ink, rowsOf } from "./harness.js";

const REQUEST = { initialTargets: ["10.0.0.0/24", "example.com"], initialExcludedTargets: ["*.private.example.com"] };

function render(state: ScopePanelState = scopeInitialState(REQUEST)) {
  const frame = scopeView({ ink, columns: 80, rows: 7, state });
  return { frame, rows: rowsOf(panelFrameRows(frame).rows) };
}

function press(state: ScopePanelState, chord: string, text?: string) {
  return scopeKey({ state, chord, text, rows: 7 });
}

describe("scope rows", () => {
  it("lists numbered targets and an add row", () => {
    const { frame, rows } = render();
    expect(frame.title).toBe("Engagement scope");
    expect(frame.counter).toBe("1/3");
    expect(frame.tags).toEqual(["[In scope (2)] Excluded (1)"]);
    expect(rows[1]).toContain("1  10.0.0.0/24");
    expect(rows[1]).toContain("×");
    expect(rows[2]).toContain("2  example.com");
    expect(rows[3]).toContain("3  + add target");
    expect(rows[3]).not.toContain("×");
  });

  it("lists the editor hints", () => {
    expect(render().frame.hints).toEqual([
      "▲▼",
      "⏎ edit",
      "Tab lists",
      "ctrl+D remove",
      "ctrl+S save",
      "ctrl+R clear list",
      "esc",
    ]);
  });

  it("shows the draft while editing", () => {
    let state = press(scopeInitialState(REQUEST), "enter").state;
    state = press(state, "backspace").state;
    const { rows } = render(state);
    expect(rows[1]).toContain("1  10.0.0.0/2");
  });
});

describe("scope keys", () => {
  it("adds a target through the add row", () => {
    let state = scopeInitialState({ initialTargets: [] });
    state = press(state, "enter").state;
    for (const char of "10.0.0.1") state = press(state, char, char).state;
    state = press(state, "enter").state;
    expect(state.targets).toEqual(["10.0.0.1"]);
    expect(state.editing).toBe(false);
  });

  it("edits an existing target in place", () => {
    let state = scopeInitialState(REQUEST);
    state = press(state, "down").state;
    state = press(state, "enter").state;
    state = press(state, "ctrl+u").state;
    for (const char of "target.dev") state = press(state, char, char).state;
    state = press(state, "enter").state;
    expect(state.targets).toEqual(["10.0.0.0/24", "target.dev"]);
  });

  it("cancels an edit without changing the list", () => {
    let state = scopeInitialState(REQUEST);
    state = press(state, "enter").state;
    state = press(state, "z", "z").state;
    state = press(state, "escape").state;
    expect(state.targets).toEqual(REQUEST.initialTargets);
    expect(state.editing).toBe(false);
  });

  it("removes with ctrl+d and clears with ctrl+r", () => {
    let state = press(scopeInitialState(REQUEST), "ctrl+d").state;
    expect(state.targets).toEqual(["example.com"]);
    state = press(state, "ctrl+r").state;
    expect(state.targets).toEqual([]);
  });

  it("never removes the add row", () => {
    const state = scopeInitialState({ initialTargets: [] });
    expect(press(state, "ctrl+d").state.targets).toEqual([]);
  });

  it("saves the target list through the overlay", async () => {
    const harness = createHarness();
    const answer = harness.overlay.openScopeEditor(REQUEST);
    expect(harness.press("ctrl+s")).toBe(true);
    await expect(answer).resolves.toEqual({ authorizedTargets: REQUEST.initialTargets, excludedTargets: REQUEST.initialExcludedTargets });
  });

  it("edits excluded wildcards without overwriting the allowed list", async () => {
    const harness = createHarness();
    const answer = harness.overlay.openScopeEditor(REQUEST);
    expect(harness.press("tab")).toBe(true);
    expect(harness.press("enter")).toBe(true);
    harness.press("ctrl+u");
    for (const char of "*.restricted.example") harness.press(char, char);
    harness.press("enter");
    harness.press("ctrl+s");
    await expect(answer).resolves.toEqual({ authorizedTargets: REQUEST.initialTargets, excludedTargets: ["*.restricted.example"] });
  });

  it("keeps exclusions when the allowed list is cleared and discards all drafts on cancel", async () => {
    const harness = createHarness();
    const answer = harness.overlay.openScopeEditor(REQUEST);
    harness.press("ctrl+r");
    harness.press("ctrl+s");
    await expect(answer).resolves.toEqual({ authorizedTargets: [], excludedTargets: REQUEST.initialExcludedTargets });
    const cancelled = harness.overlay.openScopeEditor(REQUEST);
    harness.press("tab");
    harness.press("ctrl+r");
    harness.press("escape");
    await expect(cancelled).resolves.toBeUndefined();
  });

  it("keeps a conflicting draft editable until one copy is removed", async () => {
    const harness = createHarness();
    const answer = harness.overlay.openScopeEditor({ initialTargets: ["=app.example"], initialExcludedTargets: [] });
    harness.press("tab");
    harness.press("enter");
    harness.press("a", "=APP.example.");
    harness.press("ctrl+s");
    expect(harness.overlay.getState().kind).toBe("scope-editor");
    harness.press("ctrl+d");
    harness.press("ctrl+s");
    await expect(answer).resolves.toEqual({ authorizedTargets: ["=app.example"], excludedTargets: [] });
  });

  it("requires a valid edit before saving both lists", () => {
    const draft = { ...scopeInitialState(REQUEST), editing: true, draft: "*bad.example" };
    const result = press(draft, "ctrl+s");
    expect(result.state.error).toMatch(/Invalid/);
    expect(result.state.editing).toBe(true);
    expect(result.effects).toEqual([]);
  });

  it("leaves unknown chords to the router", () => {
    expect(press(scopeInitialState(REQUEST), "ctrl+g").handled).toBe(false);
  });
});

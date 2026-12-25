import { describe, expect, it } from "vitest";
import type { PlanTask } from "../../../src/store/plan.js";
import { panelFrameRows } from "../../../src/classic/panels/panel-frame.js";
import { planBodyRowsWanted, planKey, planView, PLAN_INITIAL_STATE } from "../../../src/classic/panels/plan-panel.js";
import { allocateChrome } from "../../../src/classic/chrome/row-budget.js";
import { asciiInk, colorInk, createHarness, ink, plan, rowsOf } from "./harness.js";

function task(overrides: Partial<PlanTask> & Pick<PlanTask, "id" | "title" | "state">): PlanTask {
  return { ...overrides };
}

const TASKS: PlanTask[] = [
  task({ id: "t1", title: "Read the route handler", state: "done" }),
  task({ id: "t2", title: "Add limit/offset to the query layer", state: "in_progress", responderOwned: true }),
  task({ id: "t3", title: "Update the response shape", state: "pending" }),
  task({ id: "t4", title: "Add tests", state: "pending" }),
];

const PLAN = plan(TASKS);

function render(state = PLAN_INITIAL_STATE, focused = true, theme = ink, rows = 9) {
  const frame = planView({ ink: theme, columns: 80, rows, plan: PLAN, state, focused });
  return { frame, rows: rowsOf(panelFrameRows(frame).rows) };
}

describe("plan rows", () => {
  it("shows the progress bar and the done counter", () => {
    const { frame, rows } = render();
    expect(frame.title).toBe(`Tasks · ${PLAN.goal}`);
    expect(frame.borderColor).toBe("border");
    expect(frame.counter).toBe("1/3 done");
    expect(rows[1]).toContain("████░░░░░░░░");
    expect(rows[1]).toContain("33%");
  });

  it("uses the shared task glyphs without a second status row", () => {
    const { rows } = render();
    const body = rows.join("\n");
    expect(body).toContain("✓ Read the route handler");
    expect(body).toContain("⟳ ↳ Responder: Add limit/offset to the query layer");
    expect(body).not.toContain("RESPONDER ·");
    expect(body).toContain("○ Add tests");
  });

  it.each([
    { state: "pending", color: "foreground", titleColor: "foreground", bold: false, glyph: "◌" },
    { state: "in_progress", color: "activity", titleColor: "activity", bold: true, glyph: "⟳" },
    { state: "skipped", color: "muted", titleColor: "foreground", bold: false, glyph: "–" },
  ] as const)("shows a $state responder glyph with a safe title and no badge", ({ state, color, titleColor, bold, glyph }) => {
    const legacy = plan([task({ id: "c1", title: "Responder · npm test -- --reporter=verbose", state, responderOwned: true })]);
    const frame = planView({ ink: colorInk, columns: 80, rows: 9, state: PLAN_INITIAL_STATE, focused: false, plan: legacy });
    const body = panelFrameRows(frame).rows.join("\n");
    const openFg = colorInk.fg("foreground", "\u0000").split("\u0000")[0]!;
    expect(body).toContain(`${colorInk.fg(color, glyph)}${openFg} ${colorInk.style("↳ Responder: Background job", { fg: titleColor, bold })}`);
    expect(body).not.toMatch(/RESPONDER ·|npm test/);
    expect(planBodyRowsWanted(legacy, 80)).toBe(2);
  });

  it("colors task titles like OpenTUI v2 by task state", () => {
    const sample = plan([
      task({ id: "t1", title: "Done step", state: "done" }),
      task({ id: "t2", title: "Active step", state: "in_progress" }),
      task({ id: "t3", title: "Pending step", state: "pending" }),
      task({ id: "t4", title: "Failed step", state: "failed" }),
      task({ id: "t5", title: "Skipped step", state: "skipped" }),
    ]);
    const rows = panelFrameRows(planView({ ink: colorInk, columns: 80, rows: 9, state: PLAN_INITIAL_STATE, focused: false, plan: sample })).rows;
    expect(rows[2]).toContain(colorInk.style("Done step", { fg: "success" }));
    expect(rows[3]).toContain(colorInk.style("Active step", { fg: "activity", bold: true }));
    expect(rows[4]).toContain(colorInk.style("Pending step", { fg: "foreground" }));
    expect(rows[5]).toContain(colorInk.style("Failed step", { fg: "diffDel" }));
    expect(rows[6]).toContain(colorInk.style("Skipped step", { fg: "foreground" }));
    expect(rows[6]).toContain(colorInk.fg("muted", "–"));
  });

  it("shows completed and failed responder tasks without extra status text, rows, or failure glyph", () => {
    const finished = plan([
      task({ id: "c1", title: "Background proof", state: "done", responderOwned: true }),
      task({ id: "c2", title: "Background check", state: "failed", responderOwned: true }),
    ]);
    const frame = planView({ ink, columns: 80, rows: 9, state: PLAN_INITIAL_STATE, focused: false, plan: finished });
    const body = rowsOf(panelFrameRows(frame).rows).join("\n");
    expect(body).toContain("✓ ↳ Responder: Background proof");
    expect(body).toContain("↳ Responder: Background check");
    expect(body).not.toContain("RESPONDER ·");
    expect(body).not.toContain("✗");
    expect(planBodyRowsWanted(finished, 80)).toBe(3);
  });

  it("downgrades the bar and glyphs without Unicode", () => {
    const { rows } = render(PLAN_INITIAL_STATE, true, asciiInk);
    expect(rows[1]).toContain("####........");
    expect(rows.join("\n")).toContain("v Read the route handler");
    expect(rows.join("\n")).not.toContain("⟳");
  });

  it("offers the scroll hint only when rows are clipped", () => {
    expect(render().frame.hints).toEqual(["ctrl+H hide", "ctrl+P detail"]);
    expect(render(PLAN_INITIAL_STATE, true, ink, 5).frame.hints).toEqual([
      "ctrl+H hide",
      "ctrl+P detail",
      "▲▼ task",
    ]);
  });

  it("counts progress and wrapped title rows so every task fits", () => {
    const many = plan(
      Array.from({ length: 30 }, (_, index) =>
        task({ id: `t${index}`, title: `step ${index}`, state: "pending" }),
      ),
    );
    const wanted = planBodyRowsWanted(many, 80);
    expect(wanted).toBe(31);
    const layout = allocateChrome({
      rows: 60,
      columns: 80,
      composerTextRows: 1,
      statusRowsWanted: 1,
      toastCount: 0,
      queueCount: 0,
      responderVisible: false,
      planVisible: true,
      planRowsWanted: wanted,
      overlay: undefined,
    });
    const frame = planView({
      ink,
      columns: 80,
      rows: layout.plan,
      plan: many,
      state: PLAN_INITIAL_STATE,
      focused: false,
    });
    const body = rowsOf(panelFrameRows(frame).rows).join("\n");
    expect(body).toContain("step 0");
    expect(body).toContain("step 29");
    expect(planBodyRowsWanted(PLAN, 80)).toBe(5);
  });

  it("wraps long titles instead of ellipsizing them", () => {
    const long = plan([task({ id: "x", title: "z".repeat(200), state: "pending" })]);
    const frame = planView({
      ink,
      columns: 60,
      rows: 12,
      plan: long,
      state: PLAN_INITIAL_STATE,
      focused: false,
    });
    const body = rowsOf(panelFrameRows(frame).rows).join("");
    expect(body).not.toContain("…");
  });
});

describe("plan keys", () => {
  it("moves the focused task only when the plan region has focus", () => {
    const moved = planKey({ state: PLAN_INITIAL_STATE, chord: "down", plan: PLAN, rows: 9, focused: true });
    expect(moved.state.cursor).toBe(1);
    const ignored = planKey({ state: PLAN_INITIAL_STATE, chord: "down", plan: PLAN, rows: 9, focused: false });
    expect(ignored.handled).toBe(false);
  });

  it("opens the shared plan document in the pager on ctrl+p", () => {
    const harness = createHarness();
    harness.plan = PLAN;
    expect(harness.panels.handlePlanKey("ctrl+p", false)).toBe(true);
    const state = harness.overlay.getState();
    expect(state.kind).toBe("pager");
    if (state.kind !== "pager") throw new Error("expected pager");
    expect(state.title).toBe("Plan");
    expect(state.markdown).toBe("force");
    expect(state.body).toContain("Read the route handler");
  });

  it("hides the pane on ctrl+h", () => {
    const harness = createHarness();
    harness.plan = PLAN;
    expect(harness.panels.handlePlanKey("ctrl+h", true)).toBe(true);
    expect(harness.hidden).toHaveLength(1);
  });

  it("does nothing without a plan", () => {
    const harness = createHarness();
    expect(harness.panels.handlePlanKey("ctrl+p", true)).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import { queueRows } from "../../../src/classic/chrome/queue-rows.js";
import { queueHiddenRow, queueHiddenVisible } from "../../../src/classic/chrome/queue-hidden-row.js";
import { statusRows, type StatusViewInput } from "../../../src/classic/chrome/status-rows.js";
import { createInkTheme } from "../../../src/classic/render/ink-theme.js";
import { displayWidth, stripAnsi } from "../../../src/classic/render/measure.js";

const ink = createInkTheme({ themeHint: "dark", colorMode: "truecolor", unicode: true });
function status(): StatusViewInput {
  return {
    ink, columns: 200, allocatedRows: 1, contextChip: undefined,
    contextUsage: undefined, running: false, compacting: false, activity: undefined,
    cancelArmed: false, tick: 0, hasDraft: false,
    planVisible: false, hasActivePlan: true,
  };
}

describe("classic queue context indicator", () => {
  it("keeps queue state out of the status row under the composer", () => {
    expect(stripAnsi(statusRows(status())[0]!)).not.toMatch(/queued|ctrl\+Z/);
  });

  it("shows a hidden queue as a single row above the composer", () => {
    expect(queueHiddenVisible({ queued: 2, queueVisible: false })).toBe(true);
    expect(queueHiddenVisible({ queued: 2, queueVisible: true })).toBe(false);
    expect(queueHiddenVisible({ queued: 0, queueVisible: false })).toBe(false);
    expect(stripAnsi(queueHiddenRow({ ink, columns: 120, queued: 2, queueVisible: false }))).toMatch(/2 queued \(hidden\) · ctrl\+Z:show/);
  });

  it.each([1, 4, 12, 28, 40])("keeps the hidden queue row inside %i columns", (columns) => {
    expect(displayWidth(queueHiddenRow({ ink, columns, queued: 3, queueVisible: false }))).toBeLessThanOrEqual(columns);
  });

  it("shows a discoverable toggle in the queue header without losing its actions", () => {
    const rows = queueRows({ ink, columns: 200, allocatedRows: 3, queued: ["one", "two"], selected: 0 });
    expect(stripAnsi(rows[0]!)).toContain("ctrl+Z:hide");
    for (const action of ["ctrl+Y/V:select", "ctrl+S:send", "ctrl+]:edit", "ctrl+_:drop"]) expect(stripAnsi(rows[0]!)).toContain(action);
  });

});

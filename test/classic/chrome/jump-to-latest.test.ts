import { describe, expect, it } from "vitest";
import { jumpToLatestOverlay } from "../../../src/classic/chrome/jump-to-latest-row.js";
import { jumpToLatestLabel } from "../../../src/ui-core/rendering/jump-to-latest.js";
import { createInkTheme } from "../../../src/classic/render/ink-theme.js";
import { displayWidth, stripAnsi } from "../../../src/classic/render/measure.js";

const ink = createInkTheme({ themeHint: "dark", colorMode: "truecolor", unicode: true });

describe("jump-to-latest overlay", () => {
  it.each([1, 2, 3, 12, 24, 28, 40, 80, 120, 200])("keeps the rendered target inside %i columns", (columns) => {
    const row = "feed content ".repeat(20);
    const view = jumpToLatestOverlay({ ink, columns, row });
    if (columns < 3) {
      expect(view === undefined || displayWidth(view.line) <= columns).toBe(true);
      return;
    }
    expect(view).toBeDefined();
    const target = view!;
    expect(displayWidth(target.line)).toBeLessThanOrEqual(columns);
    const text = stripAnsi(target.line);
    const start = text.indexOf("[");
    expect(displayWidth(text.slice(0, start))).toBe(target.left);
    expect(text.slice(start, start + target.width)).toMatch(/^\[.*\]$/);
    expect(target.left + target.width).toBeLessThanOrEqual(columns);
  });

  it.each([40, 80, 120])("centers the control over the feed row in %i columns", (columns) => {
    const view = jumpToLatestOverlay({ ink, columns, row: "x".repeat(columns) })!;
    expect(Math.abs(view.left - (columns - view.left - view.width))).toBeLessThanOrEqual(1);
    const text = stripAnsi(view.line);
    expect(text).toMatch(/Latest|latest/);
    expect(text.slice(0, view.left)).toBe("x".repeat(view.left));
    expect(text.slice(view.left + view.width)).toBe("x".repeat(columns - view.left - view.width));
  });

  it("pads a short feed row so the control stays centered", () => {
    const view = jumpToLatestOverlay({ ink, columns: 80, row: "hi" })!;
    expect(stripAnsi(view.line).startsWith("hi")).toBe(true);
    expect(displayWidth(stripAnsi(view.line).slice(0, view.left))).toBe(view.left);
  });

  it("keeps ASCII and narrow labels portable", () => {
    expect(jumpToLatestLabel(20, false)).toBe("[Jump to latest]");
    expect(jumpToLatestLabel(10, false)).toBe("[Latest]");
    expect(jumpToLatestLabel(3, false)).toBe("[v]");
    expect(jumpToLatestLabel(2, true)).toBe("");
  });
});

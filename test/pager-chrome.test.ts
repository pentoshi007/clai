import { describe, expect, it } from "vitest";
import {
  centerChromeRow,
  firstPagerRow,
  padChromeRow,
  PAGER_HELP_FULL,
  PAGER_HELP_MED,
  PAGER_HELP_SHORT,
  wrapPagerLine,
} from "../src/ui-core/rendering/pager-chrome.js";
import { renderColumns } from "../src/ui-core/rendering/text-width.js";

describe("pager help hints", () => {
  it.each([PAGER_HELP_FULL, PAGER_HELP_MED, PAGER_HELP_SHORT])(
    "advertises ctrl+U:top and ctrl+D:bottom instead of home/end",
    (hint) => {
      expect(hint).toContain("ctrl+U:top");
      expect(hint).toContain("ctrl+D:bottom");
      expect(hint).not.toContain("home/end");
    },
  );
});

describe("padChromeRow", () => {
  it("returns exactly width columns", () => {
    const row = padChromeRow(
      "↑↓:scroll  ·  ctrl+R:search  ·  n/N:next  ·  c:copy  ·  q/esc:close  ·  find:npm 1/2",
      "11 lines · top",
      80,
    );
    expect(row.length).toBe(80);
    expect(row.trimEnd().endsWith("top") || row.includes("11 lines")).toBe(true);
  });

  it("keeps line count visible on narrow widths", () => {
    const row = padChromeRow("find:npm 1/2", "11 lines · top", 40);
    expect(row.length).toBe(40);
    expect(row).toMatch(/11/);
  });

  it("never exceeds width with long find + line count", () => {
    const row = padChromeRow(
      "find:verylongsearchtermthatwouldoverflow 1/99",
      "1234 lines · bottom",
      50,
    );
    expect(row.length).toBe(50);
  });

  it.each([1, 2, 4, 7])("fits tiny chrome into %i columns", (width) => {
    expect(renderColumns(padChromeRow("search and close", "100 lines", width))).toBeLessThanOrEqual(width);
  });
});

describe("centerChromeRow", () => {
  it.each(["History", "Models · Provider · live", "履歴 🧑‍💻", "e\u0301"])("centers %s using terminal columns", (title) => {
    const row = centerChromeRow(title, 40);
    expect(renderColumns(row)).toBe(40);
    expect(row.trim()).toBe(title);
    expect(Math.abs(row.length - row.trimEnd().length - (row.length - row.trimStart().length))).toBeLessThanOrEqual(1);
  });

  it.each([1, 2, 4, 8])("clips long titles to %i columns", (width) => {
    expect(renderColumns(centerChromeRow("Models · Provider · live", width))).toBe(width);
    expect(centerChromeRow("Models · Provider · live", width)).toContain("…");
  });
});

describe("lossless pager wrapping", () => {
  it.each(["  long_ascii ".repeat(30_000), "  字e\u0301 🧑‍💻 ".repeat(500)])("keeps long output intact and previews the same first row", (line) => {
    const rows = wrapPagerLine(line, 79, { preserveWhitespace: true });
    expect(rows.join("")).toBe(line);
    expect(firstPagerRow(line, 79)).toBe(rows[0]);
    expect(rows.every(row => renderColumns(row) <= 79)).toBe(true);
  });

  it.each([1, 3, 8, 24, 80])("preserves complete commands and quoted whitespace at %i columns", (width) => {
    const command = `  printf '%s' '  value    with  spaces  ' | rg --glob '*.ts' ${"nested/path/".repeat(12)}  `;
    const rows = wrapPagerLine(command, width, { preserveWhitespace: true });
    expect(rows.join("")).toBe(command);
    for (const row of rows) expect(renderColumns(row)).toBeLessThanOrEqual(width);
  });
});

import { describe, expect, it } from "vitest";
import { layoutUserPrompt, USER_MESSAGE_CHROME_COLS } from "../../src/ui-core/rendering/user-message-wrap.js";

describe("user prompt layout", () => {
  it("keeps every character when the chat column is narrow", () => {
    const text = "the text color should also change on changing day/night theme. use static color instead of hardcoded values so the UI stays readable.";
    const { lines } = layoutUserPrompt(text, 72);
    expect(lines.join("")).toBe(text);
    expect(Math.max(...lines.map(line => line.length))).toBeLessThanOrEqual(72 - USER_MESSAGE_CHROME_COLS);
  });

  it.each(["", "hi", "first\n\nthird\n", "1\n2\n3\n4\n5\n6"])('preserves short prompts: %j', text => {
    const lines = text.split("\n");
    expect(layoutUserPrompt(text, 80)).toEqual({ lines, totalRows: lines.length });
  });

  it("counts soft and hard wraps without retaining the hidden rows", () => {
    const text = Array.from({ length: 12_000 }, (_, i) => `${i}: 日本語 🧪 sample diagnostic output`).join("\n");
    const expanded = layoutUserPrompt(text, 22, 4, true);
    expect(expanded.lines.join("")).toBe(text.replaceAll("\n", ""));
    expect(expanded.totalRows).toBeGreaterThan(12_000);
    expect(layoutUserPrompt(text, 22, 4)).toEqual({ lines: expanded.lines.slice(0, 5), totalRows: expanded.lines.length });
  });
});

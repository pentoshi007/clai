import { describe, expect, it } from "vitest";
import { pickerCursorStep } from "../../src/ui-core/rendering/picker-layout.js";

describe("pickerCursorStep", () => {
  it("clamps history pickers at both ends", () => {
    const history = { historyStyle: true };
    expect(pickerCursorStep(history, 0, -1, 5)).toBe(0);
    expect(pickerCursorStep(history, 4, 1, 5)).toBe(4);
    expect(pickerCursorStep(history, 2, 1, 5)).toBe(3);
  });

  it("wraps other pickers", () => {
    expect(pickerCursorStep({}, 0, -1, 5)).toBe(4);
    expect(pickerCursorStep({}, 4, 1, 5)).toBe(0);
  });

  it("stays at zero for an empty list", () => {
    expect(pickerCursorStep({ historyStyle: true }, 0, 1, 0)).toBe(0);
    expect(pickerCursorStep({}, 0, -1, 0)).toBe(0);
  });
});

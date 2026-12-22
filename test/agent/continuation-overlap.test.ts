import { describe, expect, it } from "vitest";

import { interruptedWhitespace, resumedText, trimExactContinuationOverlap } from "../../src/agent/turn/continuation-overlap.js";

describe("trimExactContinuationOverlap", () => {
  it("removes a repeated full previous response", () => {
    expect(trimExactContinuationOverlap("alpha beta", "alpha beta gamma")).toBe(" gamma");
  });

  it("removes the longest exact suffix-prefix overlap", () => {
    const overlap = "0123456789abcdefghijklmnopqrstuvwxyz";
    expect(
      trimExactContinuationOverlap(`earlier ${overlap}`, `${overlap} continued`),
    ).toBe(" continued");
  });

  it("retains an overlap below the default minimum", () => {
    const overlap = "1234567890123456789012345678901";
    expect(trimExactContinuationOverlap(`earlier ${overlap}`, `${overlap} continued`)).toBe(
      `${overlap} continued`,
    );
  });

  it("honors an explicit minimum overlap", () => {
    expect(trimExactContinuationOverlap("prefix-abcd", "abcd-tail", 4)).toBe("-tail");
  });

  it("retains unrelated and empty-prefix continuations", () => {
    expect(trimExactContinuationOverlap("previous", "current")).toBe("current");
    expect(trimExactContinuationOverlap("", "current")).toBe("current");
  });
});

describe("interrupted text boundaries", () => {
  it("preserves whitespace from either side of a break without inserting spaces inside words", () => {
    expect(interruptedWhitespace("first", "first\n\n  ")).toBe("\n\n  ");
    expect(resumedText("first", "second", " second ")).toBe(" second");
    expect(resumedText("mid", "sentence", "sentence")).toBe("sentence");
    expect(resumedText("first ", "first second", " first second")).toBe("second");
  });

  it("ignores whitespace outside the visible prose", () => {
    expect(interruptedWhitespace("first", "first<tool_call>\n")).toBe("");
    expect(resumedText("first", "second", "  <think>private</think>second")).toBe("second");
    expect(resumedText("", "first", "  first")).toBe("first");
  });
});

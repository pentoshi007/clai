import { describe, expect, it } from "vitest";
import { SecretBuffer } from "../../src/ui-core/composer/secret-buffer.js";
import { draftAfterDeletion } from "../../src/ui-core/input/draft-deletion.js";

describe("draft deletion chords", () => {
  it.each([
    ["backspace", "ab👍🏽", "ab"],
    ["alt+backspace", "one two  ", "one "],
    ["alt+backspace", "path/to/file", "path/to/"],
    ["alt+backspace", "привет мир", "привет "],
    ["ctrl+w", "one", ""],
    ["ctrl+u", "one two", ""],
    ["ctrl+backspace", "one two", ""],
    ["super+backspace", "one two", ""],
    ["alt+backspace", "", ""],
  ])("%s turns %j into %j", (chord, before, after) => {
    expect(draftAfterDeletion(before, chord)).toBe(after);
  });

  it("ignores chords that do not delete", () => {
    for (const chord of ["left", "h", "ctrl+h", "delete", "constructor"]) expect(draftAfterDeletion("one", chord)).toBeUndefined();
  });

  it("deletes words before the cursor inside secrets", () => {
    const buffer = new SecretBuffer();
    buffer.insert("alpha beta gamma", 0);
    expect(buffer.deleteBefore(10, "word")).toBe(6);
    expect(buffer.reveal()).toBe("alpha  gamma");
    expect(buffer.deleteBefore(6, "line")).toBe(0);
    expect(buffer.length).toBe(0);
  });
});

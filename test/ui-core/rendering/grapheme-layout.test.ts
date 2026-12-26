import { describe, expect, it } from "vitest";
import { wrapCodeLine } from "../../../src/ui-core/rendering/file-diff-view.js";
import { renderInlineMarkdown, wrapAnsiLine } from "../../../src/ui-core/rendering/markdown.js";
import { stripAnsiSequences } from "../../../src/ui-core/rendering/sanitize-display.js";
import { ultraGlow } from "../../../src/ui-core/rendering/picker-accents.js";
import { wrapTaskDisclosureTitle } from "../../../src/ui-core/rendering/task-disclosure.js";
import { forEachWrappedLine, wrapPlainString } from "../../../src/ui-core/rendering/text-format.js";
import { clipEndText, clipToColumns, graphemes, graphemeSlice, middleClipText, padColumns, renderColumns } from "../../../src/ui-core/rendering/text-width.js";
import { layoutUserPrompt } from "../../../src/ui-core/rendering/user-message-wrap.js";

const words = ["किताब", "हिन्दी", "বাংলা", "അക്ഷരം", "සිංහල", "ตัวแปร", "คำ", "한국어", "안", "変数", "e\u0301", "👩🏽‍💻", "🇮🇳", "عَرَبِيّ", "שָׁלוֹם", "𝒜"];
const identifier = `dir/${words.join("_")}.ts`;
const clusters = (text: string) => Array.from(graphemes.segment(text), part => part.segment);

describe("multilingual display boundaries", () => {
  it("preserves underscores inside identifiers without disabling Markdown emphasis", () => {
    const names = "हिन्दी_नाम_मान 한국어__변수__이름 𝒜_한글_𝒞 e\u0301_file_名.ts id__dir__file";
    const text = renderInlineMarkdown(`${names} _नमस्ते_ __한글__`);
    expect(stripAnsiSequences(text)).toBe(`${names} नमस्ते 한글`);
  });

  it("keeps every source offset and wraps by cells, including the one-column case", () => {
    const text = ` ${identifier}  ${identifier} `;
    for (let width = 1; width <= 22; width++) {
      const rows = wrapPlainString(text, width);
      expect(rows.flatMap(row => clusters(row.lineText))).toEqual(clusters(text));
      expect(rows.every(row => text.slice(row.startIdx, row.endIdx) === row.lineText)).toBe(true);
      expect(rows.every(row => renderColumns(row.lineText) <= width || clusters(row.lineText).length === 1)).toBe(true);
    }
    expect(wrapPlainString("a\n\n한\n", 2).map(row => row.lineText)).toEqual(["a", "", "한", ""]);
  });

  it("stops visiting rows when the composer viewport fills", () => {
    const rows: number[] = [];
    forEachWrappedLine(identifier.repeat(100), 6, start => {
      rows.push(start);
      return rows.length < 2;
    });
    expect(rows).toHaveLength(2);
  });

  it("wraps code, narrow prompts and task titles without changing identifiers", () => {
    expect(wrapCodeLine("1234567😀한국말", 8)).toEqual(["1234567", "😀한국말"]);
    expect(wrapAnsiLine("aक\x1b[31mिb\x1b[0m", 2).map(stripAnsiSequences)).toEqual(["a", "कि", "b"]);
    const prompt = layoutUserPrompt(identifier, 12, 0, true);
    for (const rows of [wrapCodeLine(identifier, 12), prompt.lines, wrapTaskDisclosureTitle(identifier, 17, true)]) {
      expect(rows.every(row => renderColumns(row) <= 12)).toBe(true);
      expect(rows.flatMap(clusters)).toEqual(clusters(identifier));
    }
    expect(renderColumns(wrapTaskDisclosureTitle(identifier, 17, true).at(-1)!)).toBeLessThanOrEqual(10);
  });

  it("uses intact clusters for clips, excerpts, color gradients and padding", () => {
    const styled = ultraGlow(identifier, { aqua: "#008888", aquaLight: "#00cccc", white: "#ffffff" });
    expect(styled.map(span => span.text)).toEqual(clusters(identifier));
    for (let columns = 0; columns <= 24; columns++) {
      const clipped = clipToColumns(identifier, columns);
      expect(clusters(identifier).slice(0, clusters(clipped).length).join("")).toBe(clipped);
      expect(renderColumns(padColumns(identifier, columns))).toBe(columns);
      expect(renderColumns(clipEndText(identifier, columns))).toBeLessThanOrEqual(columns);
      expect(renderColumns(middleClipText(identifier, columns))).toBeLessThanOrEqual(columns);
    }
    expect(graphemeSlice("a👩🏽‍💻b", 0, 4)).toBe("a");
    expect(graphemeSlice("a👩🏽‍💻b", 4)).toBe("b");
    expect(graphemeSlice("xक्षिz", 0, 3)).toBe("x");
    expect(renderColumns("คำ")).toBe(2);
  });
});

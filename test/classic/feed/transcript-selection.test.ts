import { describe, expect, it } from "vitest";
import type { SelectionState } from "../../../src/ui-core/controllers/selection-controller.js";
import type { FeedBlock } from "../../../src/classic/feed/feed-blocks.js";
import {
  anchorAtTranscriptPointer,
  cellAtTranscriptPointer,
  classicTranscriptDocument,
  confineToTableCell,
  selectionSpanForRow,
} from "../../../src/classic/feed/transcript-selection.js";
import { renderMarkdownLines } from "../../../src/ui-core/rendering/render-markdown-lines.js";
import { semanticRangeText } from "../../../src/ui-core/state/semantic-document.js";
import {
  totalTranscriptRows,
  planTranscriptWindow,
} from "../../../src/classic/feed/transcript-window.js";

function block(key: string, itemId: string, lines: readonly string[]): FeedBlock {
  return { key, itemId, kind: "assistant", open: false, lines, turnId: undefined, sequence: 0 };
}

function state(anchor: { blockId: string; offset: number }, focus: { blockId: string; offset: number }): SelectionState {
  return {
    activePane: "transcript",
    range: { pane: "transcript", anchor, focus },
    dragging: false,
    autoscrollPane: undefined,
  };
}

describe("classic transcript selection", () => {
  it("builds stable rendered blocks and strips ANSI styling", () => {
    const blocks = [
      block("0:duplicate", "duplicate", ["\u001b[31mred\u001b[0m  ", "second"]),
      block("1:duplicate", "duplicate", ["blue"]),
    ];
    expect(classicTranscriptDocument(blocks).blocks.map(({ id, text }) => ({ id, text }))).toEqual([
      { id: "0:duplicate", text: "red\nsecond" },
      { id: "1:duplicate", text: "blue" },
    ]);
  });

  it("maps terminal geometry, source line indices, and wide columns to anchors", () => {
    const blocks = [block("0:a", "a", ["zero", "A界B"]), block("0:b", "b", ["last"])];
    const window = planTranscriptWindow(blocks, 4, 0);
    expect(window.rows.map((row) => row.lineIndex)).toEqual([0, 1, undefined, 0]);
    expect(anchorAtTranscriptPointer(window, 5, 3, { left: 2, top: 2 })).toEqual({
      blockId: "0:a",
      offset: 7,
    });
    expect(anchorAtTranscriptPointer(window, 1, 1, { left: 2, top: 2 })).toBeUndefined();
    expect(anchorAtTranscriptPointer(window, 1, 1, { left: 2, top: 2 }, true)).toEqual({
      blockId: "0:a",
      offset: 0,
    });
  });

  it("orders reversed ranges and returns visible row spans", () => {
    const blocks = [block("0:a", "a", ["alpha", "bravo"]), block("0:b", "b", ["charlie"])];
    const document = classicTranscriptDocument(blocks);
    const rows = planTranscriptWindow(blocks, totalTranscriptRows(blocks), 0).rows;
    const selection = state(
      { blockId: "0:b", offset: 3 },
      { blockId: "0:a", offset: 2 },
    );
    expect(selectionSpanForRow(rows[0]!, document, selection)).toEqual({ text: "alpha", start: 2, end: 5 });
    expect(selectionSpanForRow(rows[1]!, document, selection)).toEqual({ text: "bravo", start: 0, end: 5 });
    expect(selectionSpanForRow(rows[2]!, document, selection)).toBeUndefined();
    expect(selectionSpanForRow(rows[3]!, document, selection)).toEqual({ text: "charlie", start: 0, end: 3 });
  });

  it("reports the cell under the pointer, clamping past the line end and spanning wide glyphs", () => {
    const blocks = [block("0:a", "a", ["A界B"])];
    const window = planTranscriptWindow(blocks, 1, 0);
    const geometry = { left: 0, top: 0 };
    const offsets = (x: number) => {
      const cell = cellAtTranscriptPointer(window, x, 0, geometry)!;
      return [cell.start.offset, cell.end.offset];
    };
    expect(offsets(0)).toEqual([0, 1]);
    expect(offsets(1)).toEqual([1, 2]);
    expect(offsets(2)).toEqual([1, 2]);
    expect(offsets(3)).toEqual([2, 3]);
    expect(offsets(9)).toEqual([3, 3]);
  });

  describe("markdown table cells", () => {
    const lines = [
      "Intro paragraph",
      ...renderMarkdownLines(
        "| Name | Notes |\n| --- | --- |\n| alpha | a long note that wraps across several rendered lines |\n| beta | short |",
        { width: 40, colorMode: "none" },
      ),
    ];
    const blocks = [block("0:t", "t", lines)];
    const document = classicTranscriptDocument(blocks);
    const rows = planTranscriptWindow(blocks, totalTranscriptRows(blocks), 0).rows;
    const text = document.blocks[0]!.text;
    const plain = text.split("\n");
    const noteRows = plain.flatMap((line, index) => (/│ alpha|│\s+│/.test(line) && !/^\s*│\s+│\s+│$/.test(line) ? [index] : []));
    const lineOffset = (index: number) => plain.slice(0, index).reduce((total, line) => total + line.length + 1, 0);
    const first = noteRows[0]!;
    const last = noteRows.at(-1)!;
    const at = (line: number, column: number) => ({ blockId: "0:t", offset: lineOffset(line) + column });
    const cell = (line: number, column: number) => ({ start: at(line, column), end: at(line, column + 1) });
    const notesColumn = plain[first]!.indexOf("a long");

    it("wraps the long note over several rows", () => {
      expect(last).toBeGreaterThan(first);
    });

    it("keeps a drag that leaves the cell inside that column and row", () => {
      const pressed = cell(first, notesColumn);
      expect(confineToTableCell(document, pressed, cell(plain.length - 1, 0)).start.offset)
        .toBe(lineOffset(last) + plain[last]!.trimEnd().replace(/\s*│$/, "").length);
      expect(confineToTableCell(document, pressed, cell(0, 0)).start.offset).toBe(lineOffset(first) + notesColumn);
      const nameColumn = plain[last]!.indexOf("│") + 2;
      expect(confineToTableCell(document, pressed, cell(last, nameColumn)).start.offset).toBe(lineOffset(last) + notesColumn);
    });

    it("highlights only the cell slice on every wrapped row and copies the cell text", () => {
      const anchor = at(first, notesColumn);
      const focus = confineToTableCell(document, cell(first, notesColumn), cell(plain.length - 1, 0)).start;
      const selection = state(anchor, focus);
      for (let index = 0; index < rows.length; index += 1) {
        const span = selectionSpanForRow(rows[index]!, document, selection);
        if (index < first || index > last) expect(span).toBeUndefined();
        else {
          expect(span!.start).toBeGreaterThanOrEqual(notesColumn);
          expect(span!.text.slice(span!.start, span!.end)).not.toContain("│");
        }
      }
      expect(semanticRangeText(document, { anchor, focus })).toBe("a long note that wraps across several rendered lines");
    });

    it("keeps a backward drag from the cell padding inside the cell", () => {
      const padding = plain[last]!.lastIndexOf("│") - 1;
      const focus = confineToTableCell(document, cell(last, padding), cell(0, 0)).start;
      const selection = state(at(last, padding), focus);
      expect(selectionSpanForRow(rows[first]!, document, selection)!.start).toBe(notesColumn);
      expect(semanticRangeText(document, { anchor: at(last, padding), focus })).toBe("a long note that wraps across several rendered lines");
    });

    it("leaves selections that start outside a table linear", () => {
      const selection = state(at(0, 0), at(first, notesColumn + 3));
      const span = selectionSpanForRow(rows[first]!, document, selection);
      expect(span!.start).toBe(0);
      expect(semanticRangeText(document, { anchor: at(0, 0), focus: at(0, 5) })).toBe("Intro");
    });
  });

  describe("assistant table layouts", () => {
    const source = "| Name | Notes | Status |\n| --- | --- | --- |\n| 日本語 | wide │ glyph note that wraps onto more rows | ok |\n| beta | short | done |";
    const lines = renderMarkdownLines(source, { width: 44, colorMode: "truecolor" })
      .map((line, index) => `${index === 0 ? "• " : "  "}${line}`);
    const blocks = [block("0:t", "t", lines)];
    const document = classicTranscriptDocument(blocks);
    const plain = document.blocks[0]!.text.split("\n");
    const lineOffset = (index: number) => plain.slice(0, index).reduce((total, line) => total + line.length + 1, 0);
    const at = (line: number, column: number) => ({ blockId: "0:t", offset: lineOffset(line) + column });
    const cell = (line: number, column: number) => ({ start: at(line, column), end: at(line, column + 1) });
    const drag = (line: number, column: number, toLine: number, toColumn: number) => {
      const anchor = at(line, column);
      const focus = confineToTableCell(document, cell(line, column), cell(toLine, toColumn)).start;
      return semanticRangeText(document, { anchor, focus });
    };

    it("confines header cells when the table opens the message", () => {
      const header = plain.findIndex((line) => line.includes("Notes"));
      expect(drag(header, plain[header]!.indexOf("Notes"), header, plain[header]!.length - 1)).toBe("Notes");
    });

    it("keeps wide-glyph rows and literal dividers inside the cell", () => {
      const first = plain.findIndex((line) => line.includes("日本語"));
      const column = plain[first]!.indexOf("wide");
      expect(drag(first, column, first, plain[first]!.length - 1)).toBe("wide │ glyph note");
      const last = plain.findIndex((line) => line.includes("beta")) - 2;
      expect(drag(first, column, last, plain[last]!.length - 1)).toBe("wide │ glyph note that wraps onto more rows");
      expect(drag(first, plain[first]!.indexOf("glyph"), first, plain[first]!.indexOf("日"))).toBe("wide │ ");
    });
  });
});

import type { PagerLineSegment } from "../../ui-core/state/pager-search.js";
import { paintStyledRanges, sampleMarks, type StyleMarks, type StyledRange } from "../render/ansi-ranges.js";
import type { InkTheme, TextStyle } from "../render/ink-theme.js";

function markStyle(ink: InkTheme, kind: "match" | "active"): TextStyle {
  if (!ink.richColor) return kind === "active" ? { inverse: true, bold: true } : { inverse: true };
  return kind === "active"
    ? { bg: "searchActive", fg: "searchActiveText", bold: true }
    : { bg: "searchMatch", fg: "searchMatchText" };
}

function marksFor(ink: InkTheme, kind: PagerLineSegment["kind"]): StyleMarks | undefined {
  return kind === "plain" ? undefined : sampleMarks((text) => ink.style(text, markStyle(ink, kind)));
}

export function paintSearchMatches(ink: InkTheme, styled: string, segments: readonly PagerLineSegment[]): string {
  const ranges: StyledRange[] = [];
  let offset = 0;
  for (const segment of segments) {
    const marks = marksFor(ink, segment.kind);
    if (marks) ranges.push({ start: offset, end: offset + segment.text.length, marks });
    offset += segment.text.length;
  }
  return paintStyledRanges(styled, ranges);
}

import chalk from "chalk";
import { Box, Text } from "ink";
import { memo, type ReactNode } from "react";
import type { TranscriptWindow } from "./transcript-window.js";
import type { SelectionState } from "../../ui-core/controllers/selection-controller.js";
import type { SemanticDocument } from "../../ui-core/state/semantic-document.js";
import { selectionSpanForRow } from "./transcript-selection.js";
import { layoutWidth } from "../render/measure.js";
import type { InkTheme } from "../render/ink-theme.js";
import { paintFeedRow, type FeedHighlight } from "./feed-search.js";
import { paintStyledRanges, sampleMarks, type StyleMarks } from "../render/ansi-ranges.js";

export const LiveTail = memo(function LiveTail(props: {
  readonly window: TranscriptWindow;
  readonly rows: number;
  readonly columns?: number | undefined;
  readonly document?: SemanticDocument | undefined;
  readonly selection?: SelectionState | undefined;
  readonly ink?: InkTheme | undefined;
  readonly highlight?: FeedHighlight | undefined;
  /** Pre-painted prompt row pinned over the top transcript row while its turn is scrolled. */
  readonly sticky?: string | undefined;
  readonly footer?: string | undefined;
}): ReactNode {
  const { ink, highlight } = props;
  const filler = Math.max(0, props.rows - props.window.height);
  let marks: StyleMarks | undefined;
  const lines: string[] = props.window.rows.map((row) => {
    const span = props.document && props.selection
      ? selectionSpanForRow(row, props.document, props.selection)
      : undefined;
    if (span) {
      marks ??= sampleMarks(ink?.inverse ?? chalk.inverse);
      return paintStyledRanges(row.line, marks ? [{ start: span.start, end: span.end, marks }] : []);
    }
    const line = ink && highlight ? paintFeedRow(ink, row.line, row.key, highlight) : row.line;
    return line === "" ? " " : line;
  });
  if (props.sticky !== undefined && lines.length > 0) lines[0] = props.sticky;
  for (let index = 0; index < filler; index += 1) lines.push(" ");
  if (props.footer !== undefined && props.rows > 0) lines[props.rows - 1] = props.footer;
  const content = lines.join("\n");
  const columns = props.columns;
  const fits = columns !== undefined && props.window.rows.every((row) => layoutWidth(row.line) <= columns)
    && (props.sticky === undefined || layoutWidth(props.sticky) <= columns)
    && (props.footer === undefined || layoutWidth(props.footer) <= columns);
  let rendered: ReactNode = null;
  if (lines.length > 0) {
    rendered = fits
      ? <Text wrap="truncate">{content}</Text>
      : lines.map((line, index) => (
        <Text key={props.window.rows[index]?.key ?? `live-filler-${index}`} wrap="truncate">{line}</Text>
      ));
  }
  return <Box flexDirection="column" height={props.rows} flexShrink={0}>{rendered}</Box>;
});
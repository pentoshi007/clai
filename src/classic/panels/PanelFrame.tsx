import { Box, Text } from "ink";
import { createContext, useContext, useEffect, useSyncExternalStore, type ReactNode } from "react";
import { paintStyledRanges, sampleMarks } from "../render/ansi-ranges.js";
import { plainText } from "../render/ansi-text.js";
import { panelBodyHeight, panelBodyOrigin, panelBodyWidth, panelFrameRows, type PanelFrameInput } from "./panel-frame.js";
import { selectedLineRange, type PanelSelection, type PanelSelectionRange } from "./panel-selection.js";

export interface PanelSelectionTarget {
  readonly selection: PanelSelection;
  readonly left: number;
  readonly top: number;
}

export const PanelSelectionContext = createContext<PanelSelectionTarget | undefined>(undefined);

const subscribeNothing = (): (() => void) => () => {};
const noSelection = (): undefined => undefined;

function highlightedBody(input: PanelFrameInput, range: PanelSelectionRange | undefined): readonly string[] {
  if (!range) return input.body;
  const marks = sampleMarks(input.ink.inverse);
  if (!marks) return input.body;
  const offset = input.scroll?.offset ?? 0;
  return input.body.map((row, index) => {
    const span = selectedLineRange(range, offset + index, plainText(row).length);
    return span ? paintStyledRanges(row, [{ ...span, marks }]) : row;
  });
}

function usePanelSelection(input: PanelFrameInput): PanelSelectionRange | undefined {
  const target = useContext(PanelSelectionContext);
  const selection = target?.selection;
  useEffect(() => {
    if (!target) return;
    const columns = Math.floor(input.columns);
    const origin = panelBodyOrigin(columns, input.rows);
    target.selection.show({
      lines: input.scroll?.lines ?? input.body,
      offset: input.scroll?.offset ?? 0,
      left: target.left + origin.left,
      top: target.top + origin.top,
      width: panelBodyWidth(columns),
      height: panelBodyHeight(input.rows),
      scrollable: input.scroll !== undefined,
      source: input.source,
      decorations: input.decorations,
    });
  });
  useEffect(() => () => selection?.hide(), [selection]);
  return useSyncExternalStore(
    selection?.subscribe ?? subscribeNothing,
    selection?.getSnapshot ?? noSelection,
    selection?.getSnapshot ?? noSelection,
  );
}

export function PanelFrame(props: PanelFrameInput): ReactNode {
  const range = usePanelSelection(props);
  const { rows } = panelFrameRows({ ...props, body: highlightedBody(props, range) });
  return (
    <Box flexDirection="column" height={props.rows} flexShrink={0}>
      {rows.map((row, index) => (
        <Text key={`panel-${index}`} wrap="wrap">
          {row}
        </Text>
      ))}
    </Box>
  );
}

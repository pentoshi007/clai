import { Box, Text } from "ink";
import { memo, useEffect, useMemo, useRef, type ReactNode } from "react";
import { composerTopBorderParts } from "../../ui-core/composer/composer-gutter.js";
import type { ComposerPointerView } from "./composer-pointer.js";
import { padToWidth } from "../render/ansi-text.js";
import type { InkTheme } from "../render/ink-theme.js";
import type { ComposerFrame } from "./composer-frame.js";
import { selectedRange, type ComposerSelection } from "./composer-selection.js";
import type { EditorState } from "./editor-model.js";
import {
  layoutEditor,
  renderEditor,
  scrollTop,
  type EditorSpan,
} from "./editor-view.js";

export interface ComposerProps {
  readonly ink: InkTheme;
  readonly frame: ComposerFrame;
  readonly state: EditorState;
  readonly scrollTop?: number | undefined;
  readonly onScrollTop?: ((top: number) => void) | undefined;
  readonly accentSpans?: readonly EditorSpan[] | undefined;
  readonly selection?: ComposerSelection | undefined;
  readonly onLayout?: ((view: ComposerPointerView | undefined) => void) | undefined;
}

function borderRule(ink: InkTheme): string {
  return ink.unicode ? "━" : ink.glyphs.rule;
}

export function composerTopBorder(ink: InkTheme, frame: ComposerFrame): string {
  const rule = borderRule(ink);
  const parts = composerTopBorderParts(frame.width, frame.meta);
  const paintRule = (count: number): string =>
    count > 0 ? ink.hex(frame.borderColor, rule.repeat(count)) : "";
  const meta = parts.metaLabel ? ink.fg("muted", parts.metaLabel) : "";
  return `${paintRule(parts.leftRules)}${meta}${paintRule(parts.rightRules)}`;
}

function bottomBorder(ink: InkTheme, frame: ComposerFrame): string {
  return ink.hex(
    frame.borderColor,
    borderRule(ink).repeat(Math.max(0, frame.width)),
  );
}

export const Composer = memo(function Composer(props: ComposerProps): ReactNode {
  const { ink, frame, state } = props;
  const layout = useMemo(() => layoutEditor(state, frame.textWidth), [state, frame.textWidth]);
  const previousTop = useRef(0);
  const top = scrollTop(layout, frame.textRows, props.scrollTop ?? previousTop.current);
  if (props.onScrollTop && top !== props.scrollTop) props.onScrollTop(top);
  const selection = selectedRange(props.selection);
  const onLayout = props.onLayout;
  useEffect(() => {
    previousTop.current = top;
    onLayout?.({ state, layout, scrollTop: top, height: frame.textRows });
    return () => onLayout?.(undefined);
  }, [onLayout, state, layout, top, frame.textRows]);

  const rendered = renderEditor({
    state,
    layout,
    ink,
    height: frame.textRows,
    scrollTop: top,
    showCaret: frame.showCaret,
    placeholder: state.text.length === 0 ? frame.placeholder : undefined,
    cursorToken: frame.markColor,
    ...(props.accentSpans ? { accentSpans: props.accentSpans } : {}),
    ...(selection ? { selection } : {}),
  });

  const glyphs = ink.glyphs;

  return (
    <Box flexDirection="column" width={frame.width} flexShrink={0}>
      <Text wrap="truncate">{composerTopBorder(ink, frame)}</Text>
      {rendered.rows.map((row, index) => {
        const clipped =
          (index === 0 && rendered.clippedAbove) ||
          (index === rendered.rows.length - 1 && rendered.clippedBelow);
        const lead = index === 0 ? ink.fg(frame.markColor, `${frame.mark} `) : "  ";
        const text = padToWidth(row, frame.textWidth);
        const clipMark = ink.style(clipped ? glyphs.clip : " ", { fg: "muted", dim: true });
        const inner = padToWidth(`${lead}${text}${clipMark}`, frame.width);
        return (
          <Text key={`composer-row-${index}`} wrap="truncate">
            {inner}
          </Text>
        );
      })}
      <Text wrap="truncate">{bottomBorder(ink, frame)}</Text>
    </Box>
  );
});

import { Box, Text } from "ink";
import { memo, useEffect, useMemo, type ReactNode } from "react";
import type { Mode } from "../../types.js";
import {
  COMPOSER_MODE_GUTTER_COLUMNS,
  modeBadgeParts,
  modeGutterPadding,
} from "../../ui-core/composer/composer-gutter.js";
import { modeBadgeToken } from "../../ui-core/rendering/theme.js";
import type { ComposerPointerView } from "./composer-pointer.js";
import { clipToWidth, padToWidth } from "../render/ansi-text.js";
import type { InkTheme } from "../render/ink-theme.js";
import { layoutWidth } from "../render/measure.js";
import type { ComposerFrame } from "./composer-frame.js";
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
  readonly onLayout?: ((view: ComposerPointerView | undefined) => void) | undefined;
}

interface ComposerBorder {
  readonly topLeft: string;
  readonly topRight: string;
  readonly bottomLeft: string;
  readonly bottomRight: string;
  readonly rule: string;
  readonly vertical: string;
}

/** Heavy frame, the same one the OpenTUI composer draws. */
const HEAVY_BORDER: ComposerBorder = { topLeft: "┏", topRight: "┓", bottomLeft: "┗", bottomRight: "┛", rule: "━", vertical: "┃" };

function composerBorder(ink: InkTheme): ComposerBorder {
  if (ink.unicode) return HEAVY_BORDER;
  const g = ink.glyphs;
  return { topLeft: g.boxTopLeft, topRight: g.boxTopRight, bottomLeft: g.boxBottomLeft, bottomRight: g.boxBottomRight, rule: g.rule, vertical: g.boxVertical };
}

export function composerTopBorder(ink: InkTheme, frame: ComposerFrame): string {
  const glyphs = composerBorder(ink);
  const inner = Math.max(0, frame.width - 2);
  const paint = (text: string): string => ink.hex(frame.borderColor, text);
  if (inner === 0) return paint(`${glyphs.topLeft}${glyphs.topRight}`);
  const meta = clipToWidth(frame.meta, Math.max(0, inner - 4), "");
  if (meta === "") {
    return paint(
      `${glyphs.topLeft}${glyphs.rule.repeat(inner)}${glyphs.topRight}`,
    );
  }
  const title = ` ${meta} `;
  const leftRules = Math.max(1, inner - layoutWidth(title) - 1);
  const rightRules = Math.max(1, inner - layoutWidth(title) - leftRules);
  return (
    paint(glyphs.topLeft + glyphs.rule.repeat(leftRules)) +
    ink.fg("muted", title) +
    paint(glyphs.rule.repeat(rightRules) + glyphs.topRight)
  );
}

/**
 * Mode pill that leads the first composer row, padded to the fixed gutter.
 * Without color or block glyphs the cap is dropped and the plate pads both sides.
 */
export function composerModeGutter(ink: InkTheme, mode: Mode): string {
  const token = modeBadgeToken(mode);
  const { cap, plate } = modeBadgeParts(mode, ink.unicode && ink.inkColor(token) !== undefined);
  const badge = cap === "" ? ink.plate(token, plate) : `${ink.fg(token, cap)}${ink.plate(token, plate)}`;
  return `${badge}${modeGutterPadding(mode)}`;
}

const BLANK_GUTTER = " ".repeat(COMPOSER_MODE_GUTTER_COLUMNS);

function bottomBorder(ink: InkTheme, frame: ComposerFrame): string {
  const glyphs = composerBorder(ink);
  const inner = Math.max(0, frame.width - 2);
  return ink.hex(
    frame.borderColor,
    `${glyphs.bottomLeft}${glyphs.rule.repeat(inner)}${glyphs.bottomRight}`,
  );
}

export const Composer = memo(function Composer(props: ComposerProps): ReactNode {
  const { ink, frame, state } = props;
  const layout = useMemo(() => layoutEditor(state, frame.textWidth), [state, frame.textWidth]);
  const top = scrollTop(layout, frame.textRows, props.scrollTop ?? 0);
  if (props.onScrollTop && top !== props.scrollTop) props.onScrollTop(top);
  const onLayout = props.onLayout;
  useEffect(() => {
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
    ...(props.accentSpans ? { accentSpans: props.accentSpans } : {}),
  });

  const glyphs = ink.glyphs;
  const vertical = ink.hex(frame.borderColor, composerBorder(ink).vertical);
  const badgeGutter = composerModeGutter(ink, frame.mode);

  return (
    <Box flexDirection="column" width={frame.width} flexShrink={0}>
      <Text wrap="truncate">{composerTopBorder(ink, frame)}</Text>
      {rendered.rows.map((row, index) => {
        const clipped =
          (index === 0 && rendered.clippedAbove) ||
          (index === rendered.rows.length - 1 && rendered.clippedBelow);
        // Wrapped rows hang under the text, so the badge and mark lead only the first.
        const lead =
          index === 0 ? `${badgeGutter}${ink.fg(frame.markColor, `${frame.mark} `)}` : `${BLANK_GUTTER}  `;
        const text = padToWidth(row, frame.textWidth);
        const clipMark = ink.dim(clipped ? glyphs.clip : " ");
        const inner = padToWidth(` ${lead}${text}${clipMark}`, frame.width - 2);
        return (
          <Text key={`composer-row-${index}`} wrap="truncate">
            {`${vertical}${inner}${vertical}`}
          </Text>
        );
      })}
      <Text wrap="truncate">{bottomBorder(ink, frame)}</Text>
    </Box>
  );
});
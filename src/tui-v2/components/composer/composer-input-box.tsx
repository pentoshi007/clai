/** @jsxImportSource @opentui/react */

import { type RefObject, type ReactNode } from "react";
import {
  TextAttributes,
  type BoxRenderable,
  type KeyEvent,
  type MouseEvent,
  type TextareaRenderable,
} from "@opentui/core";
import type { Mode } from "../../../types.js";
import {
  COMPOSER_MODE_GUTTER_COLUMNS,
  modeBadgeParts,
  modeGutterPadding,
} from "../../../ui-core/composer/composer-gutter.js";
import { colorHex, modeBadgeToken, type Theme } from "../../../ui-core/rendering/theme.js";

/** Mode pill on the composer's first row; wrapped rows leave the gutter blank. */
function ComposerModeBadge(props: { readonly mode: Mode; readonly theme: Theme }): ReactNode {
  const { mode, theme } = props;
  const { cap, plate } = modeBadgeParts(mode);
  const badge = colorHex(theme[modeBadgeToken(mode)]);
  return (
    <box
      style={{
        flexDirection: "row",
        width: COMPOSER_MODE_GUTTER_COLUMNS,
        height: 1,
        flexShrink: 0,
        alignSelf: "flex-start",
      }}
    >
      <text selectable={false} content={cap} style={{ fg: badge, bg: colorHex(theme.background) }} />
      <text
        selectable={false}
        content={plate}
        style={{ fg: theme.white, bg: badge, attributes: TextAttributes.BOLD }}
      />
      <text selectable={false} content={modeGutterPadding(mode)} style={{ bg: colorHex(theme.background) }} />
    </box>
  );
}

export function ComposerInputBox(props: {
  readonly theme: Theme;
  readonly boxRef: RefObject<BoxRenderable | null>;
  readonly editorRef: RefObject<TextareaRenderable | null>;
  readonly focused: boolean;
  readonly mode: Mode;
  readonly placeholder: string;
  readonly width: number;
  readonly boxHeight: number;
  readonly metaShown: string;
  readonly chromeFg: string;
  readonly keyBindings: never;
  readonly onMouseDown: () => void;
  readonly onTextareaMouseDown?: (event: MouseEvent) => void;
  readonly onTextareaMouseMove?: (event: MouseEvent) => void;
  readonly onMouseOut?: () => void;
  readonly pastePreview?: ReactNode;
  readonly onMouseScroll: (event: MouseEvent) => void;
  readonly onSubmit: () => void;
  readonly onContentChange: () => void;
  readonly onCursorChange: () => void;
  readonly onKeyDown: (key: KeyEvent) => void;
}): ReactNode {
  const {
    theme,
    boxRef,
    editorRef,
    focused,
    mode,
    placeholder,
    width,
    boxHeight,
    metaShown,
    chromeFg,
    keyBindings,
    onMouseDown,
    onTextareaMouseDown,
    onTextareaMouseMove,
    onMouseOut,
    pastePreview,
    onMouseScroll,
    onSubmit,
    onContentChange,
    onCursorChange,
    onKeyDown,
  } = props;

  return (
    <box
      ref={boxRef}
      border
      borderStyle="heavy"
      {...(metaShown
        ? {
            title: ` ${metaShown} `,
            titleAlignment: "right" as const,
            titleColor: theme.muted,
          }
        : {})}
      style={{
        height: boxHeight,
        width,
        borderColor: chromeFg,
        backgroundColor: colorHex(theme.background),
        paddingLeft: 1,
        paddingRight: 1,
        flexDirection: "column",
        minWidth: 0,
      }}
      onMouseDown={onMouseDown}
      onMouseOut={(event) => {
        const box = boxRef.current;
        if (
          !box ||
          event.x < box.x ||
          event.y < box.y ||
          event.x >= box.x + box.width ||
          event.y >= box.y + box.height
        ) {
          onMouseOut?.();
        }
      }}
      onMouseScroll={onMouseScroll}
    >
      <box style={{ flexDirection: "row", width: "100%", flexGrow: 1, minHeight: 1 }}>
        <ComposerModeBadge mode={mode} theme={theme} />
        <text
          content="❯ "
          style={{
            fg: chromeFg,
            width: 2,
            flexShrink: 0,
            attributes: focused ? TextAttributes.BOLD : TextAttributes.DIM,
          }}
        />
        <textarea
          ref={editorRef}
          focused={focused}
          selectable
          selectionBg={theme.selection}
          selectionFg={theme.white}
          placeholder={placeholder}
          placeholderColor={theme.muted}
          textColor={theme.foreground}
          backgroundColor={colorHex(theme.background)}
          cursorColor={chromeFg}
          keyBindings={keyBindings}
          wrapMode="word"
          onSubmit={onSubmit}
          onContentChange={onContentChange}
          onCursorChange={onCursorChange}
          onKeyDown={onKeyDown}
          onMouseDown={onTextareaMouseDown ?? onMouseDown}
          {...(onTextareaMouseMove ? { onMouseMove: onTextareaMouseMove, onMouseOver: onTextareaMouseMove } : {})}
          style={{
            flexGrow: 1,
            flexShrink: 1,
            minWidth: 0,
            minHeight: 1,
            width: 0,
            height: "100%",
          }}
        />
      </box>
      {pastePreview}
    </box>
  );
}

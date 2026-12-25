/** @jsxImportSource @opentui/react */

import { type RefObject, type ReactNode } from "react";
import {
  TextAttributes,
  type BoxRenderable,
  type KeyEvent,
  type MouseEvent,
  type TextareaRenderable,
} from "@opentui/core";
import { composerTopBorderParts } from "../../../ui-core/composer/composer-gutter.js";
import { colorHex, type Theme } from "../../../ui-core/rendering/theme.js";

function ComposerTopBorder(props: {
  readonly metaShown: string;
  readonly width: number;
  readonly chromeFg: string;
  readonly theme: Theme;
}): ReactNode {
  const { metaShown, width, chromeFg, theme } = props;
  const parts = composerTopBorderParts(width, metaShown);
  const bg = colorHex(theme.background);
  const rule = (count: number): ReactNode =>
    count > 0 ? (
      <text selectable={false} content={"━".repeat(count)} style={{ fg: chromeFg, bg, flexShrink: 0 }} />
    ) : null;

  return (
    <box style={{ flexDirection: "row", width, height: 1, flexShrink: 0 }}>
      {rule(parts.leftRules)}
      {parts.metaLabel ? (
        <text selectable={false} content={parts.metaLabel} style={{ fg: theme.muted, bg, flexShrink: 0 }} />
      ) : null}
      {rule(parts.rightRules)}
    </box>
  );
}

export function ComposerInputBox(props: {
  readonly theme: Theme;
  readonly boxRef: RefObject<BoxRenderable | null>;
  readonly editorRef: RefObject<TextareaRenderable | null>;
  readonly focused: boolean;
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

  const bg = colorHex(theme.background);

  return (
    <box
      id="composer-box"
      ref={boxRef}
      style={{
        height: boxHeight,
        width,
        backgroundColor: bg,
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
      <ComposerTopBorder metaShown={metaShown} width={width} chromeFg={chromeFg} theme={theme} />
      <box
        style={{
          height: Math.max(1, boxHeight - 2),
          flexGrow: 1,
          flexShrink: 1,
          width,
          backgroundColor: bg,
          paddingLeft: 0,
          paddingRight: 1,
          flexDirection: "column",
          minWidth: 0,
        }}
      >
        <box style={{ flexDirection: "row", width: "100%", flexGrow: 1, minHeight: 1 }}>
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
            backgroundColor={bg}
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
      <text selectable={false} content={"━".repeat(Math.max(0, width))} style={{ fg: chromeFg, bg, height: 1, flexShrink: 0 }} />
    </box>
  );
}

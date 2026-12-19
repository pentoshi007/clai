/** @jsxImportSource @opentui/react */

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useKeyboard } from "@opentui/react";
import { useServices } from "../../../ui-core/react/providers.js";
import { chordFromKeyEvent, isKeyEventRelease } from "../../input/chord-from-opentui-key.js";
import {
  TextAttributes,
  type InputRenderable,
  type KeyEvent,
} from "@opentui/core";
import { contextEditPrefix, parseContextLimitInput } from "../../../ui-core/rendering/context-limit.js";
import type { Theme, ThemeColor } from "../../../ui-core/rendering/theme.js";
import { bgColor } from "../../rendering/terminal-color.js";
import { registerPagerEscape } from "../pager/pager-escape-port.js";

interface ContextLimitChipProps {
  chip: string;
  theme: Theme;
  limit: number;
  onChange: (limit: number | undefined) => void;
  openRequest?: number | undefined;
  background?: ThemeColor | undefined;
  onEditingStart?: (() => void) | undefined;
  onEditingDone?: (() => void) | undefined;
}

function ContextLimitInput({ theme, limit, onChange, close }: Pick<ContextLimitChipProps, "theme" | "limit" | "onChange"> & {
  close: () => void;
}): ReactNode {
  const inputRef = useRef<InputRenderable | null>(null);
  const [value, setValue] = useState(() => limit > 0 ? String(limit) : "");
  useEffect(() => {
    inputRef.current?.focus();
    queueMicrotask(() => inputRef.current?.focus());
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);

  const save = (next: number | undefined | null): void => {
    if (next === null) return;
    onChange(next);
    close();
  };
  const onKeyDown = (key: KeyEvent): void => {
    if (key.name !== "escape") return;
    key.preventDefault();
    close();
  };

  return (
    <box style={{ flexDirection: "row", alignItems: "center", flexShrink: 0 }}>
      <text content="ctx limit " style={{ fg: theme.muted }} />
      <input
        ref={inputRef}
        focused
        value={value}
        onInput={setValue}
        onSubmit={() => save(parseContextLimitInput(value))}
        onKeyDown={onKeyDown}
        textColor={theme.foreground}
        backgroundColor={theme.selection}
        placeholder="1m or 253k"
        placeholderColor={theme.muted}
        style={{ width: 12, minWidth: 8 }}
      />
      <box
        onMouseDown={(event) => {
          event.preventDefault();
          event.stopPropagation();
          save(undefined);
        }}
        style={{ backgroundColor: theme.chip, paddingLeft: 1, paddingRight: 1 }}
      >
        <text selectable={false} content="reset" style={{ fg: theme.white, attributes: TextAttributes.BOLD }} />
      </box>
    </box>
  );
}

function ContextLimitButton({ chip, theme, background = theme.background, open }: Pick<ContextLimitChipProps, "chip" | "theme" | "background"> & {
  open: () => void;
}): ReactNode {
  const { capabilities } = useServices();
  const [hovered, setHovered] = useState(false);
  return (
    <box
      onMouseDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
        open();
      }}
      onMouseOver={() => setHovered(true)}
      onMouseOut={() => setHovered(false)}
      style={{
        flexDirection: "row", flexShrink: 0,
        backgroundColor: bgColor(hovered ? theme.selection : background),
      }}
    >
      {hovered ? null : (
        <text selectable={false} content={contextEditPrefix(capabilities.unicode)} style={{ fg: theme.aqua }} />
      )}
      <text
        selectable={false}
        content={hovered ? "set ctx limit" : chip}
        style={{ fg: hovered ? theme.white : theme.aqua, attributes: TextAttributes.BOLD }}
      />
    </box>
  );
}

export function ContextLimitChip(props: ContextLimitChipProps): ReactNode {
  const { overlay, focus } = useServices();
  const { openRequest, onEditingStart, onEditingDone } = props;
  const editingRef = useRef(false);
  const onEditingDoneRef = useRef(onEditingDone);
  onEditingDoneRef.current = onEditingDone;
  const [editing, setEditing] = useState(false);

  const open = (): void => {
    if (editingRef.current) return;
    editingRef.current = true;
    onEditingStart?.();
    setEditing(true);
  };
  const close = (): void => {
    editingRef.current = false;
    setEditing(false);
    onEditingDoneRef.current?.();
  };
  useEffect(() => () => {
    if (editingRef.current) onEditingDoneRef.current?.();
  }, []);
  useEffect(() => {
    if (!editing || openRequest === undefined) return;
    return registerPagerEscape(() => {
      close();
      return true;
    });
  }, [editing, openRequest]);
  useEffect(() => {
    if (openRequest !== undefined && openRequest > 0) open();
  }, [openRequest]);
  useKeyboard((key) => {
    if (key.defaultPrevented || isKeyEventRelease(key) || chordFromKeyEvent(key) !== "ctrl+l") return;
    if (openRequest !== undefined || overlay.isOpen() || focus.inputCaptured) return;
    key.preventDefault();
    open();
  });

  if (editing) return <ContextLimitInput theme={props.theme} limit={props.limit} onChange={props.onChange} close={close} />;
  return <ContextLimitButton chip={props.chip} theme={props.theme} background={props.background} open={open} />;
}

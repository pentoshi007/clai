/** @jsxImportSource @opentui/react */

import { useMemo, useState, type ReactNode } from "react";
import { TextAttributes, type MouseEvent } from "@opentui/core";
import { useTerminalDimensionsContext } from "../../hooks/terminal-dimensions.js";
import type { UserItem } from "../../../ui-core/state/transcript-types.js";
import type { Theme } from "../../../ui-core/rendering/theme.js";
import { layoutUserPrompt, USER_COLLAPSE_ROWS } from "../../../ui-core/rendering/user-message-wrap.js";
import { LinkableText } from "./linkable-text.js";
import { useClickWithoutDrag } from "./use-click-without-drag.js";

const ROWS_PER_TEXT_BUFFER = 64;
const USER_MARK = "› ";
const USER_CHROME_COLS = 2 + USER_MARK.length;

export function UserMessage(props: {
  item: UserItem;
  theme: Theme;
  onOpen: (prompt: string) => void;
  contentWidth?: number | undefined;
  revealed?: boolean | undefined;
}): ReactNode {
  const { item, theme, onOpen, contentWidth, revealed } = props;
  const [expanded, setExpanded] = useState(false);
  const { width: termWidth } = useTerminalDimensionsContext();
  const wrapBudget = Math.max(20, contentWidth ?? Math.max(40, termWidth - 8));
  const showAll = expanded || revealed === true;
  const { lines, totalRows } = useMemo(
    () => layoutUserPrompt(item.text.trimEnd(), wrapBudget, USER_CHROME_COLS, showAll),
    [item.text, wrapBudget, showAll],
  );
  const click = useClickWithoutDrag(() => onOpen(item.text));

  return (
    <box
      id={item.id}
      style={{
        flexDirection: "row",
        width: "100%",
        flexShrink: 0,
        marginBottom: 1,
        paddingLeft: 1,
        paddingRight: 1,
        backgroundColor: theme.userBg,
      }}
      onMouseDown={click.onMouseDown}
      onMouseUp={click.onMouseUp}
    >
      <text
        selectable={false}
        content={USER_MARK}
        style={{ flexShrink: 0, width: USER_MARK.length, height: 1, fg: theme.userBorder }}
      />
      <box style={{ flexDirection: "column", flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
        <PromptLines lines={lines} theme={theme} />
        {totalRows > USER_COLLAPSE_ROWS ? (
          <PromptDisclosure
            id={`${item.id}-disclosure`}
            theme={theme}
            expanded={showAll}
            hiddenLines={totalRows - lines.length}
            onToggle={() => setExpanded((value) => !value)}
          />
        ) : null}
      </box>
    </box>
  );
}

function PromptLines({ lines, theme }: { lines: readonly string[]; theme: Theme }): ReactNode {
  return useMemo(() => {
    const blocks: ReactNode[] = [];
    for (let start = 0; start < lines.length; start += ROWS_PER_TEXT_BUFFER) {
      const group = lines.slice(start, start + ROWS_PER_TEXT_BUFFER);
      const text = group.map(line => line || " ").join("\n");
      blocks.push(<LinkableText key={start} text={text} rows={group.length} theme={theme} wrapMode="none" />);
    }
    return blocks;
  }, [lines, theme]);
}

function PromptDisclosure(props: {
  id: string;
  theme: Theme;
  expanded: boolean;
  hiddenLines: number;
  onToggle: () => void;
}): ReactNode {
  const { id, theme, expanded, hiddenLines, onToggle } = props;
  const [hovered, setHovered] = useState(false);
  const label = expanded ? "- click to collapse" : "+ click to expand";
  const detail = expanded ? "" : ` (${hiddenLines} more ${hiddenLines === 1 ? "line" : "lines"})`;
  const swallow = (event: MouseEvent): void => {
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <box style={{ flexDirection: "row", height: 1, flexShrink: 0 }}>
      <box
        id={id}
        onMouseOver={() => setHovered(true)}
        onMouseOut={() => setHovered(false)}
        onMouseDown={(event: MouseEvent) => {
          if (event.button !== 0) return;
          swallow(event);
          onToggle();
        }}
        onMouseUp={swallow}
        style={{ flexShrink: 0, height: 1 }}
      >
        <text
          selectable={false}
          content={label}
          style={{
            fg: hovered ? theme.cyan : theme.hint,
            attributes: hovered ? TextAttributes.BOLD : TextAttributes.NONE,
          }}
        />
      </box>
      {detail ? <text selectable={false} content={detail} style={{ fg: theme.hint }} /> : null}
    </box>
  );
}

/** @jsxImportSource @opentui/react */

import { useMemo, useState, type ReactNode } from "react";
import { TextAttributes } from "@opentui/core";
import type { MouseEvent } from "@opentui/core";
import { colorHex, type Theme } from "../../../ui-core/rendering/theme.js";
import {
  clipDiffCardText,
  collapsedFileChangesLabel,
  DIFF_TAB_WIDTH,
  diffCardMaxLineChars,
  gutterWidth,
  relativeDisplayPath,
  rowBackground,
  syntaxColor,
  type PresentedDiffRow,
} from "../../../ui-core/rendering/file-diff-view.js";
import type { FileChange } from "../../../tools/file-diff.js";
import { presentToolDiffPreviews, type ToolDiffPreview } from "../../../ui-core/rendering/tool-diff-preview.js";
import { useTerminalDimensionsContext } from "../../hooks/terminal-dimensions.js";
import { useClickWithoutDrag } from "./use-click-without-drag.js";

const SINGLE_FILE_PREVIEW_ROWS = 40;
const WRITE_MANY_PREVIEW_ROWS = 8;

/**
 * OpenTUI text renderables never clip at their box: an over-long line draws
 * straight through the card border (and re-wrapping hides the overflow).
 * Everything the diff card renders must therefore be pre-wrapped/clipped to
 * the real chat-pane width, never the raw terminal width.
 */
function diffPaneWidth(contentWidth: number | undefined, termWidth: number): number {
  return Math.max(20, contentWidth ?? termWidth - 6);
}

export function DiffActionButton(props: {
  label: string;
  theme: Theme;
  onClick: () => void;
}): ReactNode {
  const { label, theme, onClick } = props;
  const [hovered, setHovered] = useState(false);
  const fg = hovered ? theme.white : theme.muted;
  const bg = hovered ? theme.selection : colorHex(theme.background);
  return (
    <box
      onMouseDown={(event: MouseEvent) => {
        event.preventDefault();
        event.stopPropagation();
        onClick();
      }}
      onMouseUp={(event: MouseEvent) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onMouseOver={() => setHovered(true)}
      onMouseOut={() => setHovered(false)}
      style={{
        flexDirection: "row",
        alignItems: "center",
        flexShrink: 0,
        height: 1,
        backgroundColor: bg,
        marginLeft: 1,
      }}
    >
      <text
        selectable={false}
        content={hovered ? ` ${label} ` : ` ${label} `}
        style={{
          fg,
          bg,
          attributes: hovered ? TextAttributes.BOLD : TextAttributes.NONE,
        }}
      />
    </box>
  );
}

function DiffCodeRow(props: {
  gutter: string;
  spans: readonly {
    kind: import("../../../ui-core/rendering/syntax-highlight.js").SyntaxKind;
    text: string;
  }[];
  displayText: string;
  tone: "context" | "add" | "del" | "gap" | "header";
  theme: Theme;
}): ReactNode {
  const { gutter, spans, displayText, tone, theme } = props;
  const bg = rowBackground(tone, theme);
  const isGap = tone === "gap" || tone === "header";
  const toneFg = tone === "add" ? theme.diffAdd : tone === "del" ? theme.diffDel : undefined;
  const gutterFg = toneFg ?? theme.diffGutter;
  return (
    <box
      style={{
        flexDirection: "row",
        width: "100%",
        height: 1,
        flexShrink: 0,
        backgroundColor: bg ?? colorHex(theme.background),
      }}
    >
      <text selectable={false} style={{ height: 1 }}>
        <span style={{ fg: gutterFg, attributes: toneFg ? TextAttributes.NONE : TextAttributes.DIM }}>{gutter}</span>
        <span style={{ fg: gutterFg }}>{" │ "}</span>
      </text>
      <box
        style={{
          flexGrow: 1,
          flexShrink: 1,
          minWidth: 0,
          height: 1,
          ...(bg ? { backgroundColor: bg } : {}),
        }}
      >
        <text
          selectable={!isGap}
          style={{
            height: 1,
            attributes: isGap ? TextAttributes.DIM : TextAttributes.NONE,
          }}
        >
          {isGap ? (
            <span style={{ fg: theme.muted }}>{displayText}</span>
          ) : spans.length > 0 ? (
            spans.map((sp, si) => (
              <span key={si} style={{ fg: syntaxColor(sp.kind, theme) }}>
                {sp.text}
              </span>
            ))
          ) : (
            <span style={{ fg: theme.foreground }}>{displayText || " "}</span>
          )}
        </text>
      </box>
    </box>
  );
}

function clipPresentedRow(row: PresentedDiffRow, max: number): PresentedDiffRow {
  if (row.displayText.length <= max) return row;
  const clipped = clipDiffCardText(row.displayText, max);
  return { ...row, displayText: clipped, spans: [{ kind: "plain", text: clipped }] };
}

function FileDiffHunks(props: {
  change: FileChange;
  showPath: boolean;
  theme: Theme;
  onOpen: (change: FileChange) => void;
  rows: readonly PresentedDiffRow[];
  paneWidth: number;
}): ReactNode {
  const {
    change,
    showPath,
    theme,
    onOpen,
    rows,
    paneWidth,
  } = props;
  const open = useClickWithoutDrag(() => onOpen(change));
  const mark =
    change.kind === "create" ? "+" : change.kind === "overwrite" ? "~" : "·";
  const markFg =
    change.kind === "create"
      ? theme.success
      : change.kind === "overwrite"
        ? theme.activity
        : theme.toolOutput;

  const gutterChars = useMemo(() => gutterWidth(change), [change]);
  const maxLineChars = diffCardMaxLineChars(paneWidth, gutterChars);
  const shownRows = useMemo(
    () => rows.map((row) =>
      row.tone === "gap" || row.tone === "header" ? clipPresentedRow(row, maxLineChars) : row,
    ),
    [rows, maxLineChars],
  );
  return (
    <box
      style={{ flexDirection: "column", width: "100%" }}
      onMouseDown={open.onMouseDown}
      onMouseUp={open.onMouseUp}
    >
      {showPath ? (
        <text selectable style={{ height: 1 }}>
          <span style={{ fg: markFg }}>{` ${mark} `}</span>
          <span style={{ fg: theme.inputBorder }}>
            {clipDiffCardText(relativeDisplayPath(change.path), paneWidth - 7)}
          </span>
        </text>
      ) : null}
      {shownRows.map((row, ri) => (
        <DiffCodeRow
          key={ri}
          gutter={row.gutter}
          spans={row.spans}
          displayText={row.displayText}
          tone={row.tone}
          theme={theme}
        />
      ))}
    </box>
  );
}

function WriteManyCollapsedRow(props: {
  change: FileChange;
  theme: Theme;
  onOpen: (change: FileChange) => void;
  paneWidth: number;
}): ReactNode {
  const { change, theme, onOpen, paneWidth } = props;
  const open = useClickWithoutDrag(() => onOpen(change));
  const mark =
    change.kind === "create" ? "+" : change.kind === "overwrite" ? "~" : "·";
  const markFg =
    change.kind === "create"
      ? theme.success
      : change.kind === "overwrite"
        ? theme.activity
        : theme.toolOutput;
  return (
    <text
      selectable
      style={{ height: 1 }}
      onMouseDown={open.onMouseDown}
      onMouseUp={open.onMouseUp}
    >
      <span style={{ fg: markFg }}>{` ${mark} `}</span>
      <span style={{ fg: theme.inputBorder }}>
        {clipDiffCardText(relativeDisplayPath(change.path), paneWidth - 7)}
      </span>
    </text>
  );
}

export function FileDiffBody(props: {
  changes: readonly FileChange[];
  theme: Theme;
  diffExpanded: boolean;
  outputExpanded?: boolean;
  onOpen: (change: FileChange) => void;
  multiFilePreview?: boolean;
  contentWidth?: number | undefined;
}): ReactNode {
  const {
    changes,
    theme,
    diffExpanded,
    outputExpanded = false,
    onOpen,
    multiFilePreview = false,
    contentWidth,
  } = props;
  const { width: termWidth } = useTerminalDimensionsContext();
  const paneWidth = diffPaneWidth(contentWidth, termWidth);

  const label = clipDiffCardText(collapsedFileChangesLabel(changes), paneWidth - 4);
  const openPrimary = useClickWithoutDrag(() => {
    if (changes[0]) onOpen(changes[0]!);
  });

  const showHunks = diffExpanded;
  const maxFiles = multiFilePreview ? Math.min(12, changes.length) : changes.length;
  const listed = changes.slice(0, maxFiles);
  const showPaths = multiFilePreview || changes.length > 1;
  const preview = useMemo<ToolDiffPreview>(() => {
    if (!diffExpanded) return { files: [], hiddenFiles: changes.length - maxFiles };
    return presentToolDiffPreviews(changes, {
      expanded: outputExpanded,
      showPaths,
      headerRows: Number(!multiFilePreview),
      maxFiles,
      maxRowsPerFile: multiFilePreview ? WRITE_MANY_PREVIEW_ROWS : SINGLE_FILE_PREVIEW_ROWS,
      maxLineChars: (change) => diffCardMaxLineChars(paneWidth, gutterWidth(change)),
      tabWidth: DIFF_TAB_WIDTH,
    });
  }, [changes, diffExpanded, outputExpanded, showPaths, multiFilePreview, maxFiles, paneWidth]);

  return (
    <box style={{ flexDirection: "column", width: "100%", marginTop: 0 }}>
      {!multiFilePreview ? (
        <box
          style={{
            flexDirection: "row",
            width: "100%",
            height: 1,
            flexShrink: 0,
          }}
          onMouseDown={openPrimary.onMouseDown}
          onMouseUp={openPrimary.onMouseUp}
        >
          <text
            selectable
            style={{
              height: 1,
              fg: theme.foreground,
              attributes: TextAttributes.BOLD,
            }}
          >
            {label}
          </text>
        </box>
      ) : null}

      {showHunks
        ? preview.files.map(({ change, rows }, ci) => (
            <FileDiffHunks
              key={`${change.path}-${ci}`}
              change={change}
              rows={rows}
              showPath={showPaths}
              theme={theme}
              onOpen={onOpen}
              paneWidth={paneWidth}
            />
          ))
        : multiFilePreview
          ? listed.map((change, ci) => (
              <WriteManyCollapsedRow
                key={`wm-c-${ci}`}
                change={change}
                theme={theme}
                onOpen={onOpen}
                paneWidth={paneWidth}
              />
            ))
          : null}
      {preview.hiddenFiles > 0 ? (
        <text
          selectable
          content={clipDiffCardText(
            ` ··· +${preview.hiddenFiles} more files · click for full ···`,
            paneWidth - 4,
          )}
          style={{ fg: theme.muted, height: 1 }}
        />
      ) : null}
    </box>
  );
}

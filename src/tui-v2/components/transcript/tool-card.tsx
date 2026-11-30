/** @jsxImportSource @opentui/react */

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { TextAttributes } from "@opentui/core";
import { useTerminalDimensionsContext } from "../../hooks/terminal-dimensions.js";
import type { OutputSpool } from "../../../app/events/event-buffer.js";
import type { AppServices } from "../../../ui-core/bootstrap/composition-root.js";
import type { ToolItem } from "../../../ui-core/state/transcript-types.js";
import { colorHex, type Theme } from "../../../ui-core/rendering/theme.js";
import {
  batchSummaryLine,
  batchToolStatus,
  buildBatchCardsFromSpool,
  formatBatchSectionForPager,
  isBatchToolName,
  presentBatchSection,
  type BatchSection,
} from "../../../ui-core/rendering/batch-sections.js";
import {
  boundArgsRows,
  presentFsReadArgs,
  presentImageArgs,
  collapseOutputLines,
  presentOutput,
  presentTranscriptTool as presentTool,
  toolStatusText,
  toolOutputGapLabel,
  type PathArgsRow,
} from "../../../ui-core/rendering/tool-presenter.js";
import { toolElapsedLabel } from "../../../ui-core/rendering/duration.js";
import {
  openToolOutputPager,
  pathFromArgsDisplay,
} from "../../../ui-core/rendering/open-tool-output.js";
import {
  isFileMutationTool,
  type FileChange,
} from "../../../tools/file-diff.js";
import { LinkableText } from "./linkable-text.js";
import { PendingArguments } from "./pending-arguments.js";
import { useClickWithoutDrag } from "./use-click-without-drag.js";
import { DiffActionButton, FileDiffBody } from "./file-diff-card.js";
import {
  renderStyledMarkdownLines,
  styleAnsiLine,
  styledLinesWeight,
  type StyledLine,
} from "../../rendering/styled-markdown.js";
import { ObjectRenderCache, objectIdentity } from "../../../ui-core/rendering/object-render-cache.js";
import { shouldDefaultFormattedView } from "../../../ui-core/rendering/pager-view-policy.js";
import { extractFsReadFileBody } from "../../../ui-core/rendering/pager-source.js";
import { ToolOutputBranch } from "./tool-output-branch.js";
import { parseFsReadSections } from "../../../tools/fs/read-sections.js";
import { middleClipText, renderColumns } from "../../../ui-core/rendering/text-width.js";
import { ToolStatusBall } from "./tool-status-ball.js";
import { subagentCallRows, type SubagentCallRow, type SubagentCallTone } from "../../../ui-core/rendering/subagent-call-rows.js";
import { useServices } from "../../../ui-core/react/providers.js";

const MARKDOWN_PREVIEWS = new ObjectRenderCache<ToolItem, StyledLine[]>(24 * 1024 * 1024);

const EMPTY_OUTPUT = {
  lines: [] as string[],
  hiddenAboveCount: 0,
  truncatedNotice: undefined as string | undefined,
};

const STATUS_COLOR: Record<ToolItem["status"], keyof Theme> = {
  queued: "muted",
  running: "activity",
  ok: "success",
  failed: "diffDel",
  blocked: "diffDel",
};

function fileChangeLineStats(
  changes: readonly FileChange[] | undefined,
): { added: number; removed: number } | undefined {
  if (!changes?.length) return undefined;
  return changes.reduce(
    (totals, change) => ({
      added: totals.added + change.stats.added,
      removed: totals.removed + change.stats.removed,
    }),
    { added: 0, removed: 0 },
  );
}

function OutputLines(props: {
  lines: readonly string[];
  theme: Theme;
  gutterFg: string;
}): ReactNode {
  const { lines, theme, gutterFg } = props;
  const bodyFg = theme.toolOutput;
  return (
    <>
      {lines.map((line, i) => {
        const isGap = line.startsWith("…") || line.startsWith("···");
        return (
          <text
            key={i}
            selectable
            wrapMode="none"
            style={{ height: 1, width: "100%", bg: theme.statusBackground }}
          >
            <span style={{ fg: isGap ? theme.muted : gutterFg }}>{"│ "}</span>
            <span
              style={{
                fg: isGap ? theme.muted : bodyFg,
                attributes: isGap ? TextAttributes.DIM : TextAttributes.NONE,
              }}
            >
              {line}
            </span>
          </text>
        );
      })}
    </>
  );
}

function BatchSubCard(props: {
  section: BatchSection;
  theme: Theme;
  expanded: boolean;
  parentExpanded: boolean;
  onOpen: (section: BatchSection) => void;
  contentWidth: number;
}): ReactNode {
  const { section, theme, expanded, parentExpanded, onOpen, contentWidth } = props;
  const { capabilities } = useServices();
  const presented = presentBatchSection(section, expanded, contentWidth, "first-three");
  const statusText = toolStatusText(presented.statusLabel);
  const hasBody = section.body.trim().length > 0;
  const status = section.status ?? (section.ok ? "ok" : "fail");
  const borderFg =
    status === "running"
      ? theme.activity
      : status === "ok"
        ? theme.success
        : status === "cancelled"
          ? theme.muted
          : theme.diffDel;
  const statusFg = borderFg;

  const click = useClickWithoutDrag(() => {
    if (parentExpanded) return;
    onOpen(section);
  });

  let footerHint: string | undefined;
  if (presented.hasBody) {
    if (expanded) {
      footerHint = "expanded · ctrl+O to collapse";
    } else if (presented.hiddenAboveCount > 0) {
      footerHint = `+${presented.hiddenAboveCount} more · click for full · ctrl+O to expand`;
    } else {
      footerHint = "click for full · ctrl+O to expand";
    }
  }

  return (
    <box
      border
      borderStyle="rounded"
      style={{
        flexDirection: "column",
        width: "100%",
        marginTop: 1,
        marginBottom: 0,
        borderColor: borderFg,
        backgroundColor: theme.statusBackground,
        paddingLeft: 1,
        paddingRight: 1,
        paddingTop: 0,
        paddingBottom: 0,
      }}
      onMouseDown={click.onMouseDown}
      onMouseUp={click.onMouseUp}
    >
      <box style={{ flexDirection: "row", width: "100%", height: 1, flexShrink: 0 }}>
        <ToolStatusBall status={batchToolStatus(section)} theme={theme} colorMode={capabilities.colorMode} unicode={capabilities.unicode} reducedMotion={capabilities.reducedMotion} />
        <text selectable style={{ fg: statusFg, attributes: TextAttributes.BOLD }}>
          {` ${presented.name}`}
        </text>
        {statusText ? (
          <>
            <text content=" " selectable />
            <text selectable style={{ fg: statusFg, bg: theme.chip, attributes: TextAttributes.BOLD }}>
              {` ${statusText} `}
            </text>
          </>
        ) : null}
        <text content=" " selectable />
        <text selectable style={{ fg: theme.muted, attributes: TextAttributes.DIM }}>
          #{section.index}
        </text>
      </box>

      {hasBody && presented.lines.length > 0 ? (
        <box
          style={{
            flexDirection: "column",
            width: "100%",
            marginTop: 0,
            flexShrink: 1,
          }}
        >
          <OutputLines lines={presented.lines} theme={theme} gutterFg={theme.toolOutput} />
        </box>
      ) : null}

      {footerHint ? (
        <box style={{ flexDirection: "row", width: "100%", marginTop: 0 }}>
          <text selectable={false} style={{ fg: theme.cyan }}>{"› "}</text>
          <text selectable={false} style={{ fg: theme.cyan, attributes: TextAttributes.DIM }}>{footerHint}</text>
        </box>
      ) : null}
    </box>
  );
}

interface ArgsPathRow {
  readonly label: string;
  readonly path: string;
  readonly options?: string | undefined;
  readonly ok?: boolean | undefined;
}

function buildArgsPathRows(
  entries: readonly PathArgsRow[],
  noun: string,
  numbered: boolean,
  outcomes: readonly (boolean | undefined)[] = [],
): readonly ArgsPathRow[] {
  return entries.map((entry, index) => ({
    label: numbered ? `${noun} ${index + 1}/${entries.length}` : noun,
    path: entry.path,
    options: entry.options,
    ok: outcomes[index],
  }));
}

function ArgsPathRows(props: {
  rows: readonly ArgsPathRow[];
  theme: Theme;
  contentWidth: number;
}): ReactNode {
  const { rows, theme, contentWidth } = props;
  return (
    <box style={{ flexDirection: "column", width: "100%", flexShrink: 0 }}>
      {rows.map((row, index) => {
        const glyph = row.ok === undefined ? "" : `${row.ok ? "✓" : "✗"} `;
        const pathBudget = Math.max(0, contentWidth - renderColumns(`${row.label}: ${glyph}`));
        const path = middleClipText(row.path, pathBudget);
        const options = row.options ? middleClipText(row.options, Math.max(1, contentWidth - 9) * 2) : undefined;
        const pathFg = row.ok === false ? theme.diffDel : theme.inputBorder;
        return (
          <box key={index} style={{ flexDirection: "column", width: "100%", flexShrink: 0 }}>
            {options ? (
              <box style={{ flexDirection: "row", width: "100%" }}>
                <text selectable style={{ fg: theme.muted, flexShrink: 0 }}>options: </text>
                <text selectable style={{ fg: theme.inputBorder, flexShrink: 1, minWidth: 0 }}>{options}</text>
              </box>
            ) : null}
            {row.path ? (
              <box style={{ flexDirection: "row", width: "100%", height: 1, flexShrink: 0, overflow: "hidden" }}>
                <text selectable style={{ fg: theme.muted, flexShrink: 0 }}>{`${row.label}: ${glyph}`}</text>
                <box style={{ width: pathBudget, height: 1, flexShrink: 1, minWidth: 0, overflow: "hidden" }}>
                  {path === row.path ? (
                    <LinkableText text={path} theme={theme} fg={pathFg} selectable wrapMode="none" />
                  ) : (
                    <text selectable wrapMode="none" style={{ fg: pathFg, height: 1 }}>{path}</text>
                  )}
                </box>
              </box>
            ) : null}
          </box>
        );
      })}
    </box>
  );
}

const SUBAGENT_TONE: Readonly<Record<SubagentCallTone, keyof Theme>> = {
  id: "inputBorder",
  title: "toolOutput",
  meta: "muted",
  ok: "success",
  active: "activity",
  failed: "diffDel",
};

function SubagentRows(props: {
  rows: readonly SubagentCallRow[];
  theme: Theme;
  contentWidth: number;
}): ReactNode {
  const { rows, theme, contentWidth } = props;
  return (
    <box style={{ flexDirection: "column", width: "100%", flexShrink: 0 }}>
      {rows.map((row, index) => {
        let budget = Math.max(0, contentWidth - renderColumns(`${row.label}: `));
        const spans: ReactNode[] = [];
        for (const [at, segment] of row.segments.entries()) {
          if (budget <= 0) break;
          const sep = at === 0 ? "" : " · ";
          const text = middleClipText(segment.text, Math.max(1, budget - sep.length));
          budget -= renderColumns(sep + text);
          if (sep) spans.push(<span key={`s${at}`} style={{ fg: theme.muted }}>{sep}</span>);
          spans.push(<span key={at} style={{ fg: colorHex(theme[SUBAGENT_TONE[segment.tone]]) }}>{text}</span>);
        }
        return (
          <text key={index} selectable wrapMode="none" style={{ height: 1, width: "100%", flexShrink: 0 }}>
            <span style={{ fg: theme.muted }}>{`${row.label}: `}</span>
            {spans}
          </text>
        );
      })}
    </box>
  );
}

export function ToolCard(props: {
  item: ToolItem;
  theme: Theme;
  spool: OutputSpool;
  expanded: boolean;
  services: AppServices;
  onToggle: () => void;
  fileDiffExpanded?: boolean;
  onToggleFileDiff?: () => void;
  contentWidth?: number | undefined;
}): ReactNode {
  const {
    item,
    theme,
    spool,
    expanded,
    services,
    onToggle,
    fileDiffExpanded = true,
    onToggleFileDiff,
    contentWidth,
  } = props;
  const { statusLabel, name, argsLabel, argsDisplay, detail, pathLine, isFileDiff } =
    presentTool(item);
  const statusText = toolStatusText(statusLabel);
  const isFsRead = item.name === "fs.read";
  const isImageTool = item.name === "image.view" || item.name === "image.ocr";
  const isPathPagerOnly = isFsRead || item.name === "image.view";
  const fsReadArgs = useMemo(() => isFsRead ? presentFsReadArgs(item.argsDisplay) : undefined, [isFsRead, item.argsDisplay]);
  const imageArgs = useMemo(() => isImageTool ? presentImageArgs(item.argsDisplay) : undefined, [isImageTool, item.argsDisplay]);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (item.status !== "running") return;
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(clock);
  }, [item.status]);
  const elapsedLabel = toolElapsedLabel(item, now);
  const tail = spool.tail(item.toolCallId);
  const agentRows = useMemo(
    () => item.status === "blocked" ? undefined : subagentCallRows(item.name, tail),
    [item.status, item.name, tail],
  );
  const isPagerOnly = isPathPagerOnly || agentRows !== undefined;
  const fsReadSections = useMemo(() => fsReadArgs?.files ? parseFsReadSections(tail) : [], [fsReadArgs, tail]);
  const pathArgsRows = useMemo((): readonly ArgsPathRow[] | undefined => {
    if (fsReadArgs) {
      const files = fsReadArgs.files ?? [fsReadArgs];
      const outcomes = files.map((_, index) => fsReadSections.find((section) => section.index === index + 1)?.ok);
      return buildArgsPathRows(files, "file", Boolean(fsReadArgs.files), outcomes);
    }
    if (!imageArgs) return undefined;
    const images = imageArgs.images ?? [imageArgs];
    return buildArgsPathRows(images, "image", images.length > 1);
  }, [fsReadArgs, fsReadSections, imageArgs]);
  const fileChanges = item.fileChanges;
  const fileChangeStats = fileChangeLineStats(fileChanges);
  const isWriteMany = item.name === "fs.writeMany";
  const isMutation = isFileMutationTool(item.name);

  const isBatchName = isBatchToolName(item.name);
  const batchSections = useMemo(
    () => (isBatchName && tail ? buildBatchCardsFromSpool(tail) : []),
    [isBatchName, tail],
  );
  const isBatch = isBatchName && batchSections.length > 0;
  const isBatchLive = isBatchName && item.status === "running";
  const batchExpanded = expanded;

  const { width: termWidth } = useTerminalDimensionsContext();
  // The supplied pane width includes both borders and the card's horizontal padding.
  const cardInnerWidth = Math.max(0, (contentWidth ?? termWidth - 6) - 4);
  const diffPaneWidth = Math.max(20, contentWidth ?? termWidth - 6);
  const argsWidth = Math.max(8, cardInnerWidth - (argsLabel ? argsLabel.length + 2 : 0));
  const boundedArgs = useMemo(
    () => (argsDisplay ? boundArgsRows(argsDisplay, argsWidth) : undefined),
    [argsDisplay, argsWidth],
  );
  const colorMode = services.capabilities.colorMode;
  const readPath = pathFromArgsDisplay(item.argsDisplay);
  const tailFormatted = useMemo(
    () =>
      shouldDefaultFormattedView({
        kind: "tool",
        toolName: item.name,
        path: readPath,
        body: tail,
      }),
    [item.name, readPath, tail],
  );
  const formatMdRead =
    !isPagerOnly &&
    !isBatch &&
    !isBatchLive &&
    !isFileDiff &&
    !isMutation &&
    tailFormatted;
  const mdPreview = useMemo(() => {
    if (!formatMdRead || !tail.trim()) return null;
    const width = Math.max(1, cardInnerWidth - 3);
    const rendered = MARKDOWN_PREVIEWS.resolve(
      item,
      `${width}|${colorMode}|${objectIdentity(theme)}|${tail.length}`,
      () => {
        const clean = extractFsReadFileBody(tail);
        return clean.trim()
          ? renderStyledMarkdownLines(clean, {
              width,
              defaultFg: theme.toolOutput,
              stripOuterIndent: true,
              theme,
              colorMode,
            })
          : [];
      },
      styledLinesWeight,
    );
    if (rendered.length === 0) return null;
    if (expanded) return rendered.slice(0, 60);
    return collapseOutputLines(rendered, (hiddenLines) =>
      styleAnsiLine(toolOutputGapLabel(hiddenLines), theme.muted),
      rendered.length, "first-three",
    ).lines;
  }, [formatMdRead, item, tail, expanded, cardInnerWidth, theme, colorMode]);

  const presentsRawOutput =
    !(isPagerOnly || isBatch || isBatchLive || isFileDiff || isWriteMany || isMutation || formatMdRead);
  const { lines, hiddenAboveCount, truncatedNotice } = useMemo(
    () =>
      presentsRawOutput
        ? presentOutput(tail, spool.state(item.toolCallId), expanded, item.name, "first-three")
        : EMPTY_OUTPUT,
    [presentsRawOutput, tail, spool, item.toolCallId, item.outputBytes, expanded, item.name],
  );

  const hasOutputBranch = !isBatch && !isBatchLive && !isFileDiff &&
    (lines.length > 0 || Boolean(mdPreview?.length));
  const argumentStem = hasOutputBranch ? "\n│".repeat((boundedArgs?.split("\n").length ?? 1) - 1) : "";
  const statusFg = colorHex(theme[STATUS_COLOR[item.status]]);
  const highlight = statusFg;
  const statusBadgeBg =
    item.status === "ok"
      ? theme.successBg
      : item.status === "failed" || item.status === "blocked"
        ? theme.failedBg
        : item.status === "running"
          ? theme.activityBg
          : theme.chip;

  const hasWriteManyBody =
    isWriteMany && Boolean(fileChanges && fileChanges.length > 0);
  const hasBody =
    isPagerOnly ||
    isBatch ||
    isBatchLive ||
    (isFileDiff && !isWriteMany) ||
    hasWriteManyBody ||
    lines.length > 0 ||
    Boolean(mdPreview && mdPreview.length > 0) ||
    item.outputBytes > 0 ||
    Boolean(item.artifactPath);

  const canToggleOutput =
    !isPagerOnly &&
    !isFileDiff &&
    !isBatch &&
    !isBatchLive &&
    hasBody &&
    (expanded ||
      hiddenAboveCount > 0 ||
      (formatMdRead && (mdPreview?.length ?? 0) > 0));

  const openFull = (): void => {
    if (!isPagerOnly && expanded) return;
    if (item.status === "running" && !hasBody) return;
    void openToolOutputPager(services, item);
  };
  const openFullClick = useClickWithoutDrag(openFull);
  const openInputClick = useClickWithoutDrag(() => { void openToolOutputPager(services, item); });

  const openFileChange = (change: FileChange): void => {
    if (expanded) return;
    void openToolOutputPager(services, item, { fileChange: change });
  };

  const openSection = (section: BatchSection): void => {
    void openToolOutputPager(
      services,
      {
        toolCallId: item.toolCallId,
        name: section.name,
        argsDisplay: `#${section.index}`,
        artifactPath: undefined,
        fileChanges: undefined,
      },
      {
        bodyOverride: formatBatchSectionForPager(section),
        skipArtifact: true,
      },
    );
  };

  let footerHint: string | undefined;
  if (isPagerOnly) {
    footerHint = "click to open pager";
  } else if (isWriteMany && item.status !== "running") {
    const n = fileChanges?.length ?? 0;
    footerHint =
      n > 0
        ? fileDiffExpanded
          ? `${n} file${n === 1 ? "" : "s"} · click hunk · open file`
          : `${n} file${n === 1 ? "" : "s"} · expand for diffs · click for full`
        : item.status === "failed" || item.status === "blocked"
          ? "write failed · click for details"
          : undefined;
  } else if (isFileDiff && !isWriteMany && item.status !== "running") {
    footerHint = fileDiffExpanded
      ? "click hunk · open file"
      : "click title · open file";
  } else if (item.status !== "running" && hasBody) {
    if (expanded) {
      footerHint = isBatch
        ? "sub-calls expanded · click batch or sub-tool for pager · ctrl+O collapses"
        : "expanded · ctrl+O to collapse";
    } else if (isBatch) {
      footerHint =
        "click batch = all output · click sub-tool = that call · ctrl+O expands all";
    } else {
      footerHint = "click for full · ctrl+O to expand";
    }
  } else if (isBatchLive) {
    footerHint =
      "live nested sub-tools · outputs appear as each call finishes · ctrl+O expands further";
  } else if (item.status === "running" && hasBody && !expanded) {
    footerHint = "click for full · ctrl+O to expand";
  }

  const detailContent = !item.pending && detail
    ? <LinkableText text={detail} theme={theme} fg={theme.mode} selectable />
    : null;
  const summary = isBatch ? batchSummaryLine(batchSections, "glyph") : undefined;
  const summaryFg =
    isBatch &&
    batchSections.some((s) => s.status === "fail" || s.status === "cancelled")
      ? theme.mode
      : theme.muted;

  return (
    <box
      id={item.id}
      border
      borderStyle="rounded"
      style={{
        flexDirection: "column",
        width: "100%",
        marginBottom: 1,
        borderColor: highlight,
        backgroundColor: theme.statusBackground,
        paddingLeft: 1,
        paddingRight: 1,
        paddingTop: 0,
        paddingBottom: 0,
       }}
       {...(isPagerOnly
         ? {
             onMouseDown: openFullClick.onMouseDown,
             onMouseUp: openFullClick.onMouseUp,
           }
         : {})}
    >
      {}
      <box
        style={{
          flexDirection: "row",
          width: "100%",
          height: 1,
          flexShrink: 0,
          paddingTop: 0,
          paddingBottom: 0,
          marginTop: 0,
          marginBottom: 0,
          alignItems: "center",
        }}
      >
        <box
          style={{
            flexDirection: "row",
            flexGrow: 1,
            flexShrink: 1,
            minWidth: 0,
          }}
           {...(!isPagerOnly
             ? {
                 onMouseDown: openFullClick.onMouseDown,
                 onMouseUp: openFullClick.onMouseUp,
               }
             : {})}
        >
          <ToolStatusBall status={item.pending ? "queued" : item.status} theme={theme} colorMode={services.capabilities.colorMode} unicode={services.capabilities.unicode} reducedMotion={services.capabilities.reducedMotion} />
          <text
            selectable
            content={` ${name}`}
            style={{
              fg: statusFg,
              attributes: TextAttributes.BOLD,
              flexShrink: 1,
            }}
          />
          {elapsedLabel ? (
            <text
              selectable={false}
              content={` · ${elapsedLabel}`}
              style={{ fg: theme.muted, flexShrink: 0 }}
            />
          ) : null}
        </box>
        {isFileDiff && fileChangeStats ? (
          <box
            style={{
              flexDirection: "row",
              flexShrink: 0,
              alignItems: "center",
            }}
          >
            <text
              selectable={false}
              content={`+${fileChangeStats.added}`}
              style={{ fg: theme.success, attributes: TextAttributes.BOLD }}
            />
            <text content=" " selectable={false} />
            <text
              selectable={false}
              content={`-${fileChangeStats.removed}`}
              style={{ fg: theme.diffDel, attributes: TextAttributes.BOLD }}
            />
          </box>
        ) : null}
        {statusText ? (
          <>
            <text content=" " selectable={false} style={{ flexShrink: 0 }} />
            <text
              selectable={false}
              content={` ${statusText} `}
              style={{
                fg: theme.white,
                bg: statusBadgeBg,
                attributes: TextAttributes.BOLD,
                flexShrink: 0,
              }}
            />
          </>
        ) : null}
        {isFileDiff ? (
          <DiffActionButton
            label={fileDiffExpanded ? "collapse" : "expand"}
            theme={theme}
            onClick={() => onToggleFileDiff?.()}
          />
        ) : null}
        {canToggleOutput ? (
          <DiffActionButton
            label={expanded ? "collapse" : "expand"}
            theme={theme}
            onClick={onToggle}
          />
        ) : null}
        {isBatch || isBatchLive ? (
          <>
            <text content=" " selectable={false} />
            <text selectable={false} style={{ fg: theme.muted, attributes: TextAttributes.DIM }}>
              batch
            </text>
          </>
        ) : null}
      </box>

      {agentRows ? (
        <SubagentRows rows={agentRows} theme={theme} contentWidth={cardInnerWidth} />
      ) : pathArgsRows ? (
        <ArgsPathRows rows={pathArgsRows} theme={theme} contentWidth={cardInnerWidth} />
      ) : argsDisplay && argsLabel ? (
        <box
          style={{
            flexDirection: "row",
            width: "100%",
            marginTop: 0,
            marginBottom: 0,
            paddingTop: 0,
            flexShrink: 0,
          }}
          onMouseDown={openInputClick.onMouseDown}
          onMouseUp={openInputClick.onMouseUp}
        >
          <text selectable style={{ fg: theme.muted, width: argsLabel.length + 2, flexShrink: 0 }}>
            {argsLabel}:{" "}<span style={{ fg: theme.toolOutput }}>{argumentStem}</span>
          </text>
          <text selectable wrapMode="none" style={{ fg: theme.inputBorder, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
            {boundedArgs}
          </text>
        </box>
      ) : null}
      {pathLine && !isFileDiff ? (
        <box style={{ flexDirection: "row", width: "100%", marginTop: 0 }}>
          <LinkableText text={pathLine} theme={theme} fg={theme.muted} selectable />
        </box>
      ) : null}
      {item.pending ? <PendingArguments theme={theme} /> : null}
      {hasOutputBranch && detailContent ? (
        <box
          border={["left"]}
          style={{
            flexDirection: "column",
            width: "100%",
            flexShrink: 0,
            borderColor: theme.toolOutput,
            paddingLeft: 2,
          }}
        >
          {detailContent}
        </box>
      ) : detailContent}

      {summary ? (
        <text selectable style={{ fg: summaryFg, attributes: TextAttributes.DIM }}>{summary}</text>
      ) : null}

      {}
      {isBatch
        ? batchSections.map((section) => (
            <BatchSubCard
              key={`${item.id}-sub-${section.index}`}
              section={section}
              theme={theme}
              expanded={batchExpanded}
              parentExpanded={batchExpanded}
              onOpen={openSection}
              contentWidth={Math.max(0, cardInnerWidth - 6)}
            />
          ))
        : null}

      {}
      {!isBatch && !isBatchLive && isFileDiff && fileChanges && fileChanges[0]?.kind !== "delete" ? (
        <box
          style={{
            flexDirection: "column",
            width: "100%",
            marginTop: 0,
            flexShrink: 1,
          }}
        >
          <FileDiffBody
            changes={fileChanges}
            theme={theme}
            diffExpanded={fileDiffExpanded}
            outputExpanded={expanded}
            multiFilePreview={isWriteMany}
            onOpen={openFileChange}
            contentWidth={diffPaneWidth}
          />
        </box>
      ) : null}

      {}
      {hasOutputBranch ? (
        <box
          style={{
            flexDirection: "column",
            width: "100%",
            paddingLeft: 0,
            paddingRight: 0,
            paddingTop: 0,
            paddingBottom: 0,
            marginTop: 0,
            flexShrink: 1,
          }}
          onMouseDown={openFullClick.onMouseDown}
          onMouseUp={openFullClick.onMouseUp}
        >
          <ToolOutputBranch lines={lines} formatted={mdPreview} theme={theme} />
        </box>
      ) : null}

      {}
      {item.artifactPath && !isPagerOnly && !isFileDiff && !isMutation ? (
        <box
          style={{
            flexDirection: "row",
            width: "100%",
            marginTop: 0,
            height: 1,
            flexShrink: 0,
            overflow: "hidden",
          }}
        >
          <LinkableText
            text={item.artifactPath}
            theme={theme}
            fg={theme.cyan}
            selectable
            wrapMode="none"
            clipTo={cardInnerWidth}
          />
        </box>
      ) : null}
      {truncatedNotice ? (
        <text selectable style={{ fg: theme.muted, attributes: TextAttributes.ITALIC }}>
          {truncatedNotice}
        </text>
      ) : null}
      {footerHint ? (
        <box
          style={{
            flexDirection: "row",
            width: "100%",
            marginTop: 0,
            marginBottom: 0,
            paddingBottom: 0,
            height: 1,
            flexShrink: 0,
            overflow: "hidden",
          }}
          {...(expanded
            ? {}
            : {
                onMouseDown: openFullClick.onMouseDown,
                onMouseUp: openFullClick.onMouseUp,
              })}
        >
          <text selectable={false} style={{ fg: theme.cyan }}>{"› "}</text>
          <text selectable={false} style={{ fg: theme.cyan, attributes: TextAttributes.DIM }}>{footerHint}</text>
        </box>
      ) : null}
    </box>
  );
}

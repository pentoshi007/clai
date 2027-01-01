/** @jsxImportSource @opentui/react */

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { TextAttributes } from "@opentui/core";
import { useTerminalDimensionsContext } from "../../hooks/terminal-dimensions.js";
import type { OutputSpool } from "../../../app/events/event-buffer.js";
import type { AppServices } from "../../../ui-core/bootstrap/composition-root.js";
import type { ToolItem } from "../../../ui-core/state/transcript-types.js";
import { BACKGROUND_SHELL_HINT, foregroundShellId } from "../../../ui-core/actions/background-shell.js";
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
import { openToolCall } from "../../../ui-core/agents/open-tool-call.js";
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
import { subagentCallRows, subagentCallTarget, type SubagentCallRow, type SubagentCallTone } from "../../../ui-core/rendering/subagent-call-rows.js";
import { jobCallCard } from "../../../ui-core/rendering/job-call-rows.js";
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
  bodyFg: string;
}): ReactNode {
  const { lines, theme, bodyFg } = props;
  return (
    <>
      {lines.map((line, i) => {
        const isGap = line.startsWith("…") || line.startsWith("···");
        return (
          <text
            key={i}
            selectable
            wrapMode="none"
            style={{ height: 1, width: "100%", bg: colorHex(theme.background) }}
          >
            <span style={{ fg: isGap ? theme.muted : theme.toolOutput }}>{"│ "}</span>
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

function batchOutputHint(expanded: boolean, hasBody: boolean, hidden: number): string | undefined {
  if (!hasBody) return undefined;
  if (expanded) return "expanded · ctrl+O to collapse";
  const more = hidden > 0 ? `+${hidden} more · ` : "";
  return `${more}click for full · ctrl+O to expand`;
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
  const status = batchToolStatus(section);
  const statusText = toolStatusText(presented.statusLabel);
  const statusFg = colorHex(theme[section.status === "cancelled" ? "muted" : STATUS_COLOR[status]]);
  const bodyFg = section.name === "fs.read" ? theme.foreground : theme.toolOutput;
  const footerHint = batchOutputHint(expanded, presented.hasBody, presented.hiddenAboveCount);
  const click = useClickWithoutDrag(() => {
    if (!parentExpanded) onOpen(section);
  });

  return (
    <box border borderStyle="rounded" style={{
      flexDirection: "column", width: "100%", marginTop: 1, borderColor: theme.aqua,
      backgroundColor: colorHex(theme.background), paddingLeft: 1, paddingRight: 1,
    }} onMouseDown={click.onMouseDown} onMouseUp={click.onMouseUp}>
      <box style={{ flexDirection: "row", width: "100%", height: 1, flexShrink: 0 }}>
        <ToolStatusBall status={status} theme={theme} colorMode={capabilities.colorMode} unicode={capabilities.unicode} reducedMotion={capabilities.reducedMotion} />
        <text selectable style={{ fg: statusFg, attributes: TextAttributes.BOLD }}>{` ${presented.name}`}</text>
        {statusText ? <>
          <text content=" " selectable />
          <text selectable style={{ fg: statusFg, bg: theme.chip, attributes: TextAttributes.BOLD }}>{` ${statusText} `}</text>
        </> : null}
        <text content=" " selectable />
        <text selectable style={{ fg: theme.muted, attributes: TextAttributes.DIM }}>#{section.index}</text>
      </box>
      {section.body.trim() && presented.lines.length > 0 ? (
        <box style={{ flexDirection: "column", width: "100%", flexShrink: 1 }}>
          <OutputLines lines={presented.lines} theme={theme} bodyFg={bodyFg} />
        </box>
      ) : null}
      {footerHint ? (
        <box style={{ flexDirection: "row", width: "100%" }}>
          <text selectable={false} style={{ fg: theme.cyan }}>{"› "}</text>
          <text selectable={false} style={{ fg: theme.cyan, attributes: TextAttributes.DIM }}>{footerHint}</text>
        </box>
      ) : null}
    </box>
  );
}

interface ArgsPathRow {
  readonly kind: "file" | "image";
  readonly label: string;
  readonly path: string;
  readonly options?: string | undefined;
  readonly ok?: boolean | undefined;
}

function buildArgsPathRows(
  entries: readonly PathArgsRow[],
  kind: "file" | "image",
  numbered: boolean,
  outcomes: readonly (boolean | undefined)[] = [],
): readonly ArgsPathRow[] {
  return entries.map((entry, index) => ({
    kind,
    label: numbered ? `${kind} ${index + 1}/${entries.length}` : kind,
    path: entry.path,
    options: kind === "image" ? entry.options : undefined,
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
        const isFile = row.kind === "file";
        const normalPathFg = isFile ? theme.foreground : theme.inputBorder;
        const pathFg = row.ok === false ? theme.diffDel : normalPathFg;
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
                    <LinkableText text={path} theme={theme} fg={pathFg} linkFg={isFile ? pathFg : undefined} selectable wrapMode="none" />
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

type CardProps = {
  item: ToolItem;
  theme: Theme;
  spool: OutputSpool;
  expanded: boolean;
  services: AppServices;
  onToggle: () => void;
  fileDiffExpanded?: boolean;
  onToggleFileDiff?: () => void;
  contentWidth?: number | undefined;
};

function usePathRows(item: ToolItem, tail: string) {
  const { name, argsDisplay } = item;
  const files = useMemo(() => name === "fs.read" ? presentFsReadArgs(argsDisplay) : undefined, [name, argsDisplay]);
  const images = useMemo(() => name === "image.view" || name === "image.ocr"
    ? presentImageArgs(argsDisplay) : undefined, [name, argsDisplay]);
  return useMemo(() => {
    if (files) {
      const entries = files.files ?? [files];
      const sections = files.files ? parseFsReadSections(tail) : [];
      const outcomes = entries.map((_, index) => sections.find(section => section.index === index + 1)?.ok);
      return buildArgsPathRows(entries, "file", Boolean(files.files), outcomes);
    }
    if (!images) return undefined;
    const entries = images.images ?? [images];
    return buildArgsPathRows(entries, "image", entries.length > 1);
  }, [files, images, tail]);
}

function useMarkdownPreview(props: CardProps, tail: string, cardInnerWidth: number, enabled: boolean) {
  const { item, theme, services, expanded } = props;
  const colorMode = services.capabilities.colorMode;
  return useMemo(() => {
    if (!enabled || !tail.trim()) return null;
    const width = Math.max(1, cardInnerWidth - 3);
    const rendered = MARKDOWN_PREVIEWS.resolve(
      item,
      `${width}|${colorMode}|${objectIdentity(theme)}|${tail.length}`,
      () => {
        const clean = extractFsReadFileBody(tail);
        return clean.trim()
          ? renderStyledMarkdownLines(clean, { width, defaultFg: theme.toolOutput, stripOuterIndent: true, theme, colorMode })
          : [];
      },
      styledLinesWeight,
    );
    if (rendered.length === 0) return null;
    if (expanded) return rendered.slice(0, 60);
    return collapseOutputLines(rendered, (hiddenLines) =>
      styleAnsiLine(toolOutputGapLabel(hiddenLines), theme.muted), rendered.length, "first-three",
    ).lines;
  }, [enabled, item, tail, expanded, cardInnerWidth, theme, colorMode]);
}

function useToolOutput(props: CardProps, tail: string, innerWidth: number, enabled: boolean) {
  const { item, spool, expanded } = props;
  const readPath = pathFromArgsDisplay(item.argsDisplay);
  const formatted = useMemo(() => enabled && shouldDefaultFormattedView({
    kind: "tool", toolName: item.name, path: readPath, body: tail,
  }), [enabled, item.name, readPath, tail]);
  const mdPreview = useMarkdownPreview(props, tail, innerWidth, formatted);
  const raw = enabled && !formatted;
  const { lines, hiddenAboveCount, truncatedNotice } = useMemo(() => raw
    ? presentOutput(tail, spool.state(item.toolCallId), expanded, item.name, "first-three")
    : EMPTY_OUTPUT, [raw, tail, spool, item.toolCallId, item.outputBytes, expanded, item.name]);
  const hasOutput = lines.length > 0 || Boolean(mdPreview?.length);
  const hasBody = hasOutput || item.outputBytes > 0 || Boolean(item.artifactPath);
  const canToggle = expanded || hiddenAboveCount > 0 || Boolean(mdPreview?.length);
  return { lines, mdPreview, truncatedNotice, hasOutput, hasBody, canToggle };
}

function useCardContent(props: CardProps) {
  const { item, spool, contentWidth } = props;
  const { width: termWidth } = useTerminalDimensionsContext();
  const paneWidth = contentWidth ?? termWidth - 6;
  const innerWidth = Math.max(0, paneWidth - 4);
  const tail = spool.tail(item.toolCallId);
  const basePresentation = presentTool(item);
  const compact = useMemo(() => {
    if (item.status === "blocked") return undefined;
    const agent = subagentCallRows(item.name, tail || item.summary || "", item.argsDisplay);
    if (agent) return { rows: agent };
    return jobCallCard(item, tail);
  }, [item, tail]);
  const presentation = compact?.title ? { ...basePresentation, name: compact.title } : basePresentation;
  const agentRows = compact?.rows;
  const opensAgent = useMemo(() => agentRows !== undefined && subagentCallTarget(item.name, tail || item.summary || "") !== undefined, [agentRows, item.name, item.summary, tail]);
  const pagerOnly = item.name === "fs.read" || item.name === "image.view" || agentRows !== undefined;
  const batchName = isBatchToolName(item.name);
  const sections = useMemo(() => batchName && tail ? buildBatchCardsFromSpool(tail) : [], [batchName, tail]);
  const batch = sections.length > 0 || (batchName && item.status === "running");
  const mutation = isFileMutationTool(item.name);
  const regular = !pagerOnly && !batch && !presentation.isFileDiff;
  const output = useToolOutput(props, tail, innerWidth, regular && !mutation);
  const pathRows = usePathRows(item, tail);
  return { ...props, presentation, agentRows, opensAgent, pathRows, sections, batch, pagerOnly, regular, mutation,
    output, innerWidth, paneWidth, fileDiffExpanded: props.fileDiffExpanded ?? true };
}

type Card = ReturnType<typeof useCardContent>;

function hasCardBody(card: Card): boolean {
  if (card.pagerOnly || card.batch || card.output.hasBody) return true;
  if (card.item.name === "fs.writeMany") return Boolean(card.item.fileChanges?.length);
  return card.presentation.isFileDiff;
}

function Elapsed({ item, theme }: Pick<Card, "item" | "theme">): ReactNode {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (item.status !== "running") return;
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(clock);
  }, [item.status]);
  const label = toolElapsedLabel(item, now);
  return label ? <text selectable={false} content={` · ${label}`} style={{ fg: theme.muted, flexShrink: 0 }} /> : null;
}

function statusBackground(item: ToolItem, theme: Theme): string {
  if (item.status === "ok") return theme.successBg;
  if (item.status === "failed" || item.status === "blocked") return theme.failedBg;
  return item.status === "running" ? theme.activityBg : theme.chip;
}

function OutputToggle({ card }: { card: Card }): ReactNode {
  if (card.presentation.isFileDiff) {
    return <DiffActionButton label={card.fileDiffExpanded ? "collapse" : "expand"} theme={card.theme}
      onClick={() => card.onToggleFileDiff?.()} />;
  }
  if (!card.regular || !card.output.hasBody || !card.output.canToggle) return null;
  return <DiffActionButton label={card.expanded ? "collapse" : "expand"} theme={card.theme} onClick={card.onToggle} />;
}

function Header({ card, click }: { card: Card; click: ReturnType<typeof useClickWithoutDrag> }): ReactNode {
  const { item, theme, services, presentation, batch } = card;
  const { isFileDiff, statusLabel, name } = presentation;
  const status = toolStatusText(statusLabel);
  const stats = isFileDiff ? fileChangeLineStats(item.fileChanges) : undefined;
  const { colorMode, unicode, reducedMotion } = services.capabilities;
  return (
    <box style={{ flexDirection: "row", width: "100%", height: 1, flexShrink: 0, alignItems: "center" }}>
      <box style={{ flexDirection: "row", flexGrow: 1, flexShrink: 1, minWidth: 0 }} {...(card.pagerOnly ? {} : click)}>
        <ToolStatusBall status={item.pending ? "queued" : item.status} theme={theme} colorMode={colorMode}
          unicode={unicode} reducedMotion={reducedMotion} />
        <text selectable content={` ${name}`}
          style={{ fg: colorHex(theme[STATUS_COLOR[item.status]]), attributes: TextAttributes.BOLD, flexShrink: 1 }} />
        <Elapsed item={item} theme={theme} />
      </box>
      {stats ? (
        <box style={{ flexDirection: "row", flexShrink: 0, alignItems: "center" }}>
          <text selectable={false} content={`+${stats.added}`} style={{ fg: theme.success, attributes: TextAttributes.BOLD }} />
          <text content=" " selectable={false} />
          <text selectable={false} content={`-${stats.removed}`} style={{ fg: theme.diffDel, attributes: TextAttributes.BOLD }} />
        </box>
      ) : null}
      {status ? (
        <>
          <text content=" " selectable={false} style={{ flexShrink: 0 }} />
          <text selectable={false} content={` ${status} `}
            style={{ fg: theme.white, bg: statusBackground(item, theme), attributes: TextAttributes.BOLD, flexShrink: 0 }} />
        </>
      ) : null}
      <OutputToggle card={card} />
      {batch ? (
        <>
          <text content=" " selectable={false} />
          <text selectable={false} style={{ fg: theme.muted, attributes: TextAttributes.DIM }}>batch</text>
        </>
      ) : null}
    </box>
  );
}

function Arguments({ card }: { card: Card }): ReactNode {
  const { item, theme, innerWidth, agentRows, pathRows, services, output } = card;
  const { argsDisplay, argsLabel } = card.presentation;
  const click = useClickWithoutDrag(() => openToolCall(services, item));
  const width = Math.max(8, innerWidth - (argsLabel ? argsLabel.length + 2 : 0));
  const args = useMemo(() => argsDisplay ? boundArgsRows(argsDisplay, width) : "", [argsDisplay, width]);
  if (agentRows) return <SubagentRows rows={agentRows} theme={theme} contentWidth={innerWidth} />;
  if (pathRows) return <ArgsPathRows rows={pathRows} theme={theme} contentWidth={innerWidth} />;
  if (!argsDisplay || !argsLabel) return null;
  const stem = output.hasOutput ? "\n│".repeat(args.split("\n").length - 1) : "";
  return (
    <box style={{ flexDirection: "row", width: "100%", flexShrink: 0 }} {...click}>
      <text selectable style={{ fg: theme.muted, width: argsLabel.length + 2, flexShrink: 0 }}>
        {argsLabel}:{" "}<span style={{ fg: theme.toolOutput }}>{stem}</span>
      </text>
      <text selectable wrapMode="none" style={{ fg: theme.foreground, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>{args}</text>
    </box>
  );
}

function BatchOutput({ card }: { card: Card }): ReactNode {
  const { sections, theme, services, item, expanded, innerWidth } = card;
  if (!sections.length) return null;
  const summary = batchSummaryLine(sections, "glyph");
  const failed = sections.some(s => s.status === "fail" || s.status === "cancelled");
  const openSection = (section: BatchSection): void => {
    void openToolOutputPager(services, {
      toolCallId: item.toolCallId, name: section.name, argsDisplay: `#${section.index}`,
      artifactPath: undefined, fileChanges: undefined,
    }, { bodyOverride: formatBatchSectionForPager(section), skipArtifact: true });
  };
  return (
    <>
      {summary ? <text selectable style={{ fg: failed ? theme.mode : theme.muted, attributes: TextAttributes.DIM }}>{summary}</text> : null}
      {sections.map(section => (
        <BatchSubCard key={`${item.id}-sub-${section.index}`} section={section} theme={theme} expanded={expanded}
          parentExpanded={expanded} onOpen={openSection} contentWidth={Math.max(0, innerWidth - 6)} />
      ))}
    </>
  );
}

function CardOutput({ card, click }: { card: Card; click: ReturnType<typeof useClickWithoutDrag> }): ReactNode {
  const { item, theme, output, services, expanded, presentation } = card;
  if (card.batch) return <BatchOutput card={card} />;
  if (presentation.isFileDiff && item.fileChanges && item.fileChanges[0]?.kind !== "delete") {
    const open = (change: FileChange): void => {
      if (!expanded) void openToolOutputPager(services, item, { fileChange: change });
    };
    return (
      <box style={{ flexDirection: "column", width: "100%", flexShrink: 1 }}>
        <FileDiffBody changes={item.fileChanges} theme={theme} diffExpanded={card.fileDiffExpanded} outputExpanded={expanded}
          multiFilePreview={item.name === "fs.writeMany"} onOpen={open} contentWidth={Math.max(20, card.paneWidth)} />
      </box>
    );
  }
  if (!output.hasOutput) return null;
  return (
    <box style={{ flexDirection: "column", width: "100%", flexShrink: 1 }} {...click}>
      <ToolOutputBranch lines={output.lines} formatted={output.mdPreview} theme={theme} />
    </box>
  );
}

function fileHints(card: Card): string | undefined {
  const { item, fileDiffExpanded } = card;
  if (item.name !== "fs.writeMany") return fileDiffExpanded ? "click hunk · open file" : "click title · open file";
  const n = item.fileChanges?.length ?? 0;
  if (n > 0) {
    const label = `${n} file${n === 1 ? "" : "s"}`;
    return fileDiffExpanded ? `${label} · click hunk · open file` : `${label} · expand for diffs · click for full`;
  }
  if (item.status === "failed" || item.status === "blocked") return "write failed · click for details";
}

function batchHint(card: Card): string {
  if (card.item.status === "running") return "live nested sub-tools · outputs appear as each call finishes · ctrl+O expands further";
  return card.expanded ? "sub-calls expanded · click batch or sub-tool for pager · ctrl+O collapses"
    : "click batch = all output · click sub-tool = that call · ctrl+O expands all";
}

function disclosureHint(card: Card): string | undefined {
  const { item, expanded } = card;
  if (card.opensAgent) return "click to open agent";
  if (card.pagerOnly) return "click to open pager";
  if (item.status !== "running" && (item.name === "fs.writeMany" || card.presentation.isFileDiff)) return fileHints(card);
  if (card.batch) return batchHint(card);
  if (!hasCardBody(card)) return;
  if (!expanded) return "click for full · ctrl+O to expand";
  if (item.status !== "running") return "expanded · ctrl+O to collapse";
}

function shellHints(card: Card): string[] {
  const available = card.innerWidth - 2;
  const disclosure = card.expanded ? "ctrl+O to collapse" : "ctrl+O to expand";
  const full = !card.expanded && card.output.hasBody ? `click for full · ${disclosure}` : disclosure;
  const suffix = ` · ${BACKGROUND_SHELL_HINT}`;
  if (renderColumns(full + suffix) <= available) return [full + suffix];
  if (renderColumns(disclosure + suffix) <= available) return [disclosure + suffix];
  return [disclosure, BACKGROUND_SHELL_HINT];
}

function CardFooter({ card, click }: { card: Card; click: ReturnType<typeof useClickWithoutDrag> }): ReactNode {
  const { item, theme, innerWidth, output, expanded } = card;
  const hints = foregroundShellId(item) ? shellHints(card) : [disclosureHint(card)];
  const row = { width: "100%", height: 1, flexShrink: 0, overflow: "hidden" } as const;
  return (
    <>
      {item.artifactPath && card.regular && !card.mutation ? (
        <box style={{ ...row, flexDirection: "row" }}>
          <LinkableText text={item.artifactPath} theme={theme} fg={theme.cyan} selectable wrapMode="none" clipTo={innerWidth} />
        </box>
      ) : null}
      {output.truncatedNotice ? (
        <text selectable style={{ fg: theme.muted, attributes: TextAttributes.ITALIC }}>{output.truncatedNotice}</text>
      ) : null}
      {hints.map(hint => hint ? (
        <box key={hint} style={{ ...row, flexDirection: "row" }} {...(expanded ? {} : click)}>
          <text selectable={false} style={{ fg: theme.cyan }}>{"› "}</text>
          <text selectable={false} style={{ fg: theme.cyan, attributes: TextAttributes.DIM }}>{hint}</text>
        </box>
      ) : null)}
    </>
  );
}

export function ToolCard(props: CardProps): ReactNode {
  const card = useCardContent(props);
  const { item, services, theme, expanded, presentation, output, pagerOnly } = card;
  const { detail, pathLine, isFileDiff } = presentation;
  const click = useClickWithoutDrag(() => {
    if (!pagerOnly && expanded) return;
    if (item.status === "running" && !hasCardBody(card)) return;
    openToolCall(services, item);
  });
  const info = !item.pending && detail ? <LinkableText text={detail} theme={theme} fg={theme.mode} selectable /> : null;
  return (
    <box id={item.id} border borderStyle="rounded" style={{
      flexDirection: "column", width: "100%", marginBottom: 1, borderColor: theme.aqua,
      backgroundColor: colorHex(theme.background), paddingLeft: 1, paddingRight: 1,
    }} {...(pagerOnly ? click : {})}>
      <Header card={card} click={click} />
      <Arguments card={card} />
      {pathLine && !isFileDiff ? (
        <box style={{ flexDirection: "row", width: "100%" }}>
          <LinkableText text={pathLine} theme={theme} fg={theme.muted} selectable />
        </box>
      ) : null}
      {item.pending ? <PendingArguments theme={theme} /> : null}
      {output.hasOutput && info ? (
        <box border={["left"]} style={{ flexDirection: "column", width: "100%", flexShrink: 0, borderColor: theme.toolOutput, paddingLeft: 2 }}>
          {info}
        </box>
      ) : info}
      <CardOutput card={card} click={click} />
      <CardFooter card={card} click={click} />
    </box>
  );
}

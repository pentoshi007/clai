/** @jsxImportSource @opentui/react */

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { TextAttributes } from "@opentui/core";
import { useTerminalDimensionsContext } from "../../hooks/terminal-dimensions.js";
import { compactionTokenLabel, type CompactedItem } from "../../../ui-core/state/transcript-types.js";
import type { Theme } from "../../../ui-core/rendering/theme.js";
import type { AppServices } from "../../../ui-core/bootstrap/composition-root.js";
import { displayCompactSummary } from "../../../ui-core/state/transcript-hydrate.js";
import { EMPTY_MARKDOWN_STREAM_CACHE, type MarkdownStreamCache } from "../../../ui-core/rendering/streaming-markdown.js";
import { renderStyledStreamingMarkdown, type StyledLine } from "../../rendering/styled-markdown.js";
import { liveCompactionHeadTail } from "../../../ui-core/rendering/thinking-tail.js";
import { useClickWithoutDrag } from "./use-click-without-drag.js";
import { compactionElapsedLabel } from "../../../ui-core/rendering/duration.js";
import { createCompactionPagerSource } from "../../../ui-core/rendering/compaction-pager-source.js";

function useElapsedLabel(item: CompactedItem): string | undefined {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!item.streaming) return;
    const clock = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(clock);
  }, [item.streaming]);
  return compactionElapsedLabel(item, now);
}

function previewLines(lines: StyledLine[], streaming: boolean, expanded: boolean): (StyledLine | string)[] {
  const head = 4;
  const tail = streaming ? 6 : 0;
  const hidden = lines.length - head - tail;
  if (expanded || hidden <= 0) return lines;
  const gap = streaming ? `${hidden} streaming lines omitted` : `${hidden} more lines`;
  return [...lines.slice(0, head), `··· ${gap} ···`, ...lines.slice(lines.length - tail)];
}

function openCompaction(services: AppServices, item: CompactedItem, title: string, summary: string): void {
  if (item.streaming) {
    services.overlay.openPager("Compacted context · streaming", "", createCompactionPagerSource(services, item), undefined, "force");
    return;
  }
  const detail = item.error ? `${summary}\n\nCompaction failed: ${item.error}`.trim() : summary;
  services.overlay.openPager(title, detail, undefined, undefined, "force");
}

export function CompactedRow(props: {
  item: CompactedItem;
  theme: Theme;
  services: AppServices;
  contentWidth?: number | undefined;
  expanded: boolean;
}): ReactNode {
  const { item, theme, services, contentWidth, expanded } = props;
  const colorMode = services.capabilities.colorMode;
  const { width: termWidth } = useTerminalDimensionsContext();
  const width = contentWidth === undefined ? Math.max(40, termWidth - 8) : Math.max(20, contentWidth - 2);
  const streaming = item.streaming === true;
  const summary = useMemo(() => streaming ? item.summary : displayCompactSummary(item.summary), [streaming, item.summary]);
  const text = streaming && !expanded ? liveCompactionHeadTail(summary) : summary;
  const cache = useRef<MarkdownStreamCache>(EMPTY_MARKDOWN_STREAM_CACHE);
  const lines = useMemo(() => {
    if (!text) return [];
    const rendered = renderStyledStreamingMarkdown({ text, streaming, cache: cache.current,
      options: { width, defaultFg: theme.foreground, stripOuterIndent: true, theme, colorMode } });
    cache.current = rendered.cache;
    return previewLines(rendered.lines, streaming, expanded);
  }, [text, streaming, width, theme, colorMode, expanded]);
  const elapsed = useElapsedLabel(item);
  const heading = item.error ? "Compaction failed" : "Compacted context";
  const tokens = compactionTokenLabel(item);
  const title = [heading, tokens].filter(Boolean).join(" · ");
  const click = useClickWithoutDrag(() => openCompaction(services, item, title, summary));
  return (
    <box id={item.id} border borderStyle="rounded" onMouseDown={click.onMouseDown} onMouseUp={click.onMouseUp}
      style={{ flexDirection: "column", width: "100%", marginBottom: 1, borderColor: theme.activity,
        backgroundColor: theme.statusBackground, paddingLeft: 1, paddingRight: 1 }}>
      <text selectable style={{ width: "100%" }}>
        <span style={{ fg: theme.activity, attributes: TextAttributes.BOLD }}>
          {`✦ ${heading}${streaming ? " …" : ""}${elapsed ? ` · ${elapsed}` : ""}`}
        </span>
        {tokens && <span style={{ fg: theme.muted, attributes: TextAttributes.DIM }}>{` ${tokens}`}</span>}
      </text>
      {streaming && !lines.length && <text style={{ fg: theme.muted }}>Building compacted memory…</text>}
      {lines.map((content, index) => <text key={index} content={content} selectable wrapMode="none" style={{ width: "100%" }} />)}
      {item.error && <text selectable style={{ fg: theme.diffDel }}>{`Compaction failed: ${item.error}`}</text>}
      <text style={{ fg: theme.cyan, attributes: TextAttributes.DIM }}>› click to open pager</text>
    </box>
  );
}

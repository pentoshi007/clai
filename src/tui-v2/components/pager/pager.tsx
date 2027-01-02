/** @jsxImportSource @opentui/react */

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useKeyboard, useRenderer } from "@opentui/react";
import { RGBA, StyledText, TextAttributes, type MouseEvent, type ScrollBoxRenderable, type TextChunk } from "@opentui/core";
import { useTerminalDimensionsContext } from "../../hooks/terminal-dimensions.js";
import { overlaySize } from "../../../ui-core/layout/overlay-size.js";
import type { AppServices } from "../../../ui-core/bootstrap/composition-root.js";
import { colorHex, type Theme } from "../../../ui-core/rendering/theme.js";
import { chordFromKeyEvent } from "../../input/chord-from-opentui-key.js";
import type { ArtifactPagerSource } from "../../../ui-core/rendering/artifact-pager-source.js";
import { fitOneLine, padChromeRow, PAGER_HELP_FULL, PAGER_HELP_MED, PAGER_HELP_MIN, PAGER_HELP_SHORT } from "../../../ui-core/rendering/pager-chrome.js";
import { preparePagerDisplay, type PagerMarkdownMode } from "../../rendering/pager-markdown.js";
import { extractFsReadFileBody, stripPagerLineGutters } from "../../../ui-core/rendering/pager-source.js";
import { sanitizeDisplayText } from "../../../ui-core/rendering/sanitize-display.js";
import { pagerCommandColor, pagerRegionsForPage, type PagerBodyRegions } from "../../../ui-core/rendering/pager-regions.js";
import { PagerLine, bodyOnlyForCopy, parseDiffLine } from "./pager-line.js";
import { buildPagerRows, pagerRowId, pagerRowSearch, pagerRowWindow, readMetadataPathRange, slicePagerSpans, type PagerRow } from "./pager-rows.js";
import { usePagerDocument, type PagerDocument } from "./pager-document.js";
import { usePagerViewport } from "./pager-viewport.js";
import { usePagerFind } from "./pager-find.js";
import { bgColor } from "../../rendering/terminal-color.js";
import { codeBlockCopyAt } from "../../../ui-core/rendering/code-block-copy.js";
import { copyCodeBlock } from "../../../ui-core/actions/copy-code-block.js";

export interface PagerProps {
  readonly services: AppServices;
  readonly theme: Theme;
  readonly title: string;
  readonly body: string;
  readonly source?: ArtifactPagerSource | undefined;
  readonly highlightPath?: string | undefined;
  readonly markdown?: PagerMarkdownMode | undefined;
  readonly regions?: PagerBodyRegions | undefined;
}

export { bodyOnlyForCopy } from "./pager-line.js";
type ViewMode = "formatted" | "raw";
const HIDDEN_SCROLLBARS = { visible: false, showArrows: false } as const;

function useGeometry() {
  const term = useTerminalDimensionsContext();
  const size = overlaySize(term.width, term.height);
  const border = size.width >= 5 && size.height >= 3;
  const innerH = Math.max(1, size.height - (border ? 2 : 0));
  const padding = size.width >= 8 ? 1 : 0;
  const cols = Math.max(1, size.width - (border ? 2 : 0) - padding * 2);
  const bodyRows = Math.max(1, innerH - Number(innerH >= 3) - Number(innerH >= 2));
  return { size, border, padding, innerH, cols, height: bodyRows };
}

function formatBody(body: string): string {
  const stripped = stripPagerLineGutters(body);
  if (/^\d+:\s?|^#\s*fs\.read\b/m.test(body)) return extractFsReadFileBody(body) || stripped;
  return stripped;
}

function usePagerLayout(props: PagerProps, doc: PagerDocument, cols: number, mode: ViewMode) {
  const { theme, services, source, highlightPath, regions } = props;
  const raw = mode === "raw";
  const colorMode = services.capabilities.colorMode;
  const display = useMemo(() => {
    const body = doc.body.replace(/\t/g, "    ");
    const clean = !raw && !source?.diffLines ? formatBody(body) : body;
    return preparePagerDisplay({ body: clean, width: cols, mode: raw ? "plain" : "force", defaultFg: theme.foreground,
      theme, colorMode, quotePrefix: source?.quotePrefix, literalQuotes: source?.literalQuotes,
      lineChangeColors: source?.lineChangeColors, diffLines: source?.diffLines });
  }, [doc.body, cols, raw, theme, source, colorMode]);
  const lines = useMemo(() => display.lines.map(line => line.plain), [display]);
  const useDiffGutters = raw && Boolean(highlightPath) && cols >= 16;
  const searchLines = useMemo(() => useDiffGutters ? lines.map(line => parseDiffLine(line)?.code ?? line) : lines, [lines, useDiffGutters]);
  const tone = source?.commandTone?.() ?? regions?.inputTone;
  const isReadOutput = raw && props.title === "fs.read" && props.markdown !== "force";
  const readPage = doc.page?.offset ? "continued" : "first";
  const rows = useMemo(() => buildPagerRows({ display, lines, contentCols: cols, useDiffGutters,
    highlightPath: raw ? highlightPath ?? "" : "", wrapRows: true,
    regions: raw ? pagerRegionsForPage(source?.regions ? source.regions() : regions, doc.page?.offset) : undefined,
    readPage: isReadOutput ? readPage : undefined,
  }), [display, lines, cols, useDiffGutters, highlightPath, raw, source, regions, doc.page?.offset, tone, isReadOutput, readPage]);
  return { rows, display, lines, searchLines, tone, path: raw && highlightPath ? highlightPath : props.title };
}

function usePagerView(props: PagerProps) {
  const renderer = useRenderer();
  const geometry = useGeometry();
  const scroll = useRef<ScrollBoxRenderable>(null);
  const doc = usePagerDocument(props.source, props.body, scroll);
  const [mode, setMode] = useState<ViewMode>(props.markdown === "force" ? "formatted" : "raw");
  const layout = usePagerLayout(props, doc, geometry.cols, mode);
  const viewport = usePagerViewport(scroll, doc, geometry.height, layout.rows.length);
  const [status, setStatus] = useState<string>();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  function flash(text: string): void {
    clearTimeout(timer.current);
    setStatus(text);
    doc.clearError();
    timer.current = setTimeout(() => setStatus(undefined), 1800);
  }
  const find = usePagerFind(layout.searchLines, layout.rows, doc, viewport, flash);
  const changeMode = (next: ViewMode): void => {
    setMode(next);
    find.select(-1);
    flash(next === "formatted" ? "view: formatted (markdown)" : "view: raw");
    queueMicrotask(() => scroll.current?.scrollTo(0));
  };
  return { ...props, renderer, geometry, layout, doc, viewport, scroll, find, mode, changeMode, status, flash };
}
type View = ReturnType<typeof usePagerView>;

function scrollAction(action: string, v: View): boolean {
  const height = v.viewport.height;
  const half = Math.max(1, Math.floor(height / 2));
  switch (action) {
    case "pager.line-up": v.viewport.move(-1); break;
    case "pager.line-down": v.viewport.move(1); break;
    case "pager.page-up": v.viewport.move(-height); break;
    case "pager.page-down": v.viewport.move(height); break;
    case "pager.half-page-up": v.viewport.move(-half); break;
    case "pager.half-page-down": v.viewport.move(half); break;
    case "pager.top": v.doc.jump("top"); break;
    case "pager.bottom": v.doc.jump("bottom"); break;
    default: return false;
  }
  return true;
}

async function copyBody(v: View): Promise<void> {
  try {
    const body = v.source ? await v.source.readAll() : v.body;
    await v.services.ports.clipboard.writeText(bodyOnlyForCopy(body));
    v.flash("copied all");
    v.services.toast.success("Copied pager body", { key: "clipboard", durationMs: 1500 });
  } catch {
    v.flash("copy failed");
    v.services.toast.error("Copy failed", { key: "clipboard" });
  }
}

function toggleFollow(v: View): void {
  if (!v.doc.canFollow) { v.flash("this view has no live source"); return; }
  v.flash(v.doc.following ? "follow paused" : "following live output");
  v.doc.toggleFollow();
}

function usePagerKeys(v: View): void {
  useKeyboard(key => {
    if (key.defaultPrevented || key.eventType === "release") return;
    const chord = chordFromKeyEvent(key);
    const action = v.services.router.resolve(chord, "pager");
    if (v.find.open) {
      if (chord === "escape") v.find.clear();
      else if (action === "pager.search" || chord === "up") v.find.step(-1);
      else if (chord === "down") v.find.step(1);
      else return;
    } else if (action) {
      if (!scrollAction(action, v)) viewAction(action, v);
    } else if (chord === "escape" && v.find.active) v.find.clear();
    else return;
    key.preventDefault();
  });
}

function viewAction(action: string, v: View): void {
  switch (action) {
    case "pager.search": v.find.edit(true); break;
    case "pager.next-match": v.find.step(1); break;
    case "pager.prev-match": v.find.step(-1); break;
    case "pager.copy": void copyBody(v); break;
    case "pager.format": v.changeMode("formatted"); break;
    case "pager.raw": v.changeMode("raw"); break;
    case "pager.toggle-follow": toggleFollow(v); break;
    case "pager.close": if (v.find.active) v.find.clear(); else v.services.overlay.close(); break;
  }
}

function scrollPosition(v: View): string {
  const page = v.doc.page;
  if (!page || page.offset === 0 && page.nextOffset === page.totalBytes) return v.viewport.hint;
  const fraction = v.viewport.top / Math.max(1, v.layout.rows.length - v.viewport.height);
  const byte = page.offset + fraction * (page.nextOffset - page.offset);
  return `${Math.round(100 * Math.min(1, byte / page.totalBytes))}%`;
}

function footerHint(v: View): string {
  if (v.doc.error) return `pager error: ${v.doc.error}`;
  if (v.status) return v.status;
  if (v.find.active) return "n/N:next  ·  esc:clear-find  ·  q:close";
  const width = Math.max(12, Math.floor(v.geometry.cols * 0.78));
  if (v.doc.canFollow) {
    const live = v.doc.following ? "● following" : "❙❙ paused (running)";
    const state = v.source?.isGrowing?.() ? live : "finished";
    return fitOneLine([`l:${v.doc.following ? "pause" : "follow"}  ·  ${state}  ·  c:copy`, `l:follow  ·  ${state}`, state], width);
  }
  const label = v.mode === "formatted" ? "fmt" : "raw";
  return fitOneLine([`f:format  ·  r:raw  ·  view:${label}  ·  c:copy`, `f:fmt  ·  r:raw  ·  ${label}`, "f:format  ·  r:raw  ·  c:copy"], width);
}

function PagerHeader({ v }: { v: View }): ReactNode {
  const { cols } = v.geometry;
  const { theme, find } = v;
  if (find.open) {
    const status = find.active ? find.label || "no matches" : "type to search";
    const hint = fitOneLine([`${status} · ↑↓ prev/next · enter done · esc clear`, status], Math.max(8, Math.floor(cols * 0.35)));
    return <box style={{ flexDirection: "row", width: "100%", height: 1, minWidth: 0 }}>
      <text selectable={false} content=" ctrl+R " style={{ fg: colorHex(theme.background), bg: theme.cyan, attributes: TextAttributes.BOLD, height: 1 }} />
      <text selectable={false} content=" " style={{ height: 1 }} />
      <input focused value={find.query} onInput={find.change} onSubmit={find.submit} textColor={theme.foreground} backgroundColor={colorHex(theme.background)} style={{ flexGrow: 1, minWidth: 0 }} />
      <text selectable={false} content={hint} style={{ fg: theme.muted, flexShrink: 0, height: 1 }} />
    </box>;
  }
  const hints = find.active ? [`find:${find.query.trim()} ${find.label}`, `find:${find.label}`, "find"] : [PAGER_HELP_FULL, PAGER_HELP_MED, PAGER_HELP_SHORT, PAGER_HELP_MIN, "ctrl+R:search · q:close"];
  const left = fitOneLine(hints, Math.max(8, Math.floor(cols * 0.65)));
  const page = v.doc.page;
  const partial = page && (page.offset > 0 || page.nextOffset < page.totalBytes);
  const pos = scrollPosition(v);
  const right = partial ? pos : `${v.layout.lines.length} lines · ${pos}`;
  return <text selectable={false} content={padChromeRow(left, right, cols)} style={{ fg: theme.muted, height: 1, width: "100%" }} />;
}

function readMetadataStyle(line: string, row: PagerRow, offset: number, theme: Theme): StyledText | undefined {
  const range = readMetadataPathRange(line);
  if (!range) return undefined;
  const start = Math.max(0, range.start - offset);
  const end = Math.max(0, range.end - offset);
  const aqua = RGBA.fromHex(theme.aqua);
  const chunks: TextChunk[] = [
    { __isChunk: true, text: row.line.slice(0, start), fg: aqua },
    { __isChunk: true, text: row.line.slice(start, end), fg: RGBA.fromHex(theme.foreground) },
    { __isChunk: true, text: row.line.slice(end), fg: aqua },
  ];
  return new StyledText(chunks.filter((chunk) => chunk.text.length > 0));
}

function styledPagerRow(v: View, row: PagerRow, offset: number): StyledText | undefined {
  const line = v.layout.display.lines[row.index]!;
  if (row.kind === "read-metadata") return readMetadataStyle(line.plain, row, offset, v.theme);
  if (row.kind !== "markdown" || !line.styled) return undefined;
  return new StyledText(slicePagerSpans(line.styled.chunks, offset, row.line.length));
}

function copyCodeBlockAt(v: View, row: PagerRow, event: MouseEvent): void {
  if (row.kind !== "markdown" || event.button !== 0 || !event.target) return;
  const code = codeBlockCopyAt(v.layout.lines, row.index, (row.textOffset ?? 0) + event.x - event.target.screenX);
  if (code === undefined) return;
  event.preventDefault();
  v.renderer.clearSelection();
  copyCodeBlock(v.services, code);
}

function renderRow(v: View, row: PagerRow): ReactNode {
  const { layout, find, theme } = v;
  const offset = row.textOffset ?? 0;
  const search = pagerRowSearch(find.grouped.get(row.index), offset, row.textLength ?? row.line.length);
  const styled = styledPagerRow(v, row, offset);
  const styledMode = row.kind === "markdown" || styled !== undefined;
  return <box key={row.key} style={{ height: 1, flexShrink: 0, width: "100%" }} onMouseDown={event => copyCodeBlockAt(v, row, event)}>
    <PagerLine id={pagerRowId(row)} line={row.line} index={row.index} theme={theme} matches={search.matches} activeMatchIndex={search.active}
      hasQuery={find.active} highlightPath={styledMode ? "" : layout.path} spans={row.spans}
      styled={styled} markdownMode={styledMode}
      diffGutters={row.kind === "diff"}
      tone={row.tone} fg={row.kind === "read-metadata" ? theme.aqua : undefined} />
  </box>;
}

function PagerContent({ v }: { v: View }): ReactNode {
  const { layout, viewport, geometry, theme } = v;
  const { start, end } = pagerRowWindow(layout.rows.length, viewport.top, viewport.height);
  const command = v.source?.commandText?.();
  const rows = useMemo(() => layout.rows.slice(start, end).map(row => renderRow(v, row)),
    [layout.rows, start, end, layout.display, layout.path, v.find.grouped, theme]);
  return <scrollbox ref={v.scroll} viewportCulling scrollY scrollX={false} stickyScroll={v.doc.following} stickyStart="bottom"
    scrollbarOptions={HIDDEN_SCROLLBARS} verticalScrollbarOptions={HIDDEN_SCROLLBARS} horizontalScrollbarOptions={HIDDEN_SCROLLBARS}
    style={{ flexGrow: 1, flexShrink: 1, width: "100%", minHeight: 1, backgroundColor: bgColor(theme.background), paddingLeft: geometry.padding, paddingRight: geometry.padding }}
    onMouseScroll={event => viewport.wheel(event.scroll?.direction)}>
    {command ? <text id="pager-command" selectable wrapMode="word" content={`${sanitizeDisplayText(command)}\n`}
      style={{ width: "100%", flexShrink: 0, fg: colorHex(theme[pagerCommandColor(layout.tone ?? "running")]), bg: bgColor(theme.background) }} /> : null}
    <box key="before" style={{ height: start, flexShrink: 0 }} />{rows}<box key="after" style={{ height: layout.rows.length - end, flexShrink: 0 }} />
  </scrollbox>;
}

function PagerFooter({ v, bar }: { v: View; bar: Record<string, unknown> }): ReactNode {
  return <box style={bar}>
    <text selectable={false} content={padChromeRow(footerHint(v), scrollPosition(v), v.geometry.cols)} wrapMode="none"
      style={{ fg: v.doc.error ? v.theme.mode : v.theme.muted, width: "100%", height: 1 }} />
  </box>;
}

export function Pager(props: PagerProps): ReactNode {
  const v = usePagerView(props);
  usePagerKeys(v);
  const { theme, geometry } = v;
  const bar = { width: "100%", height: 1, flexShrink: 0, backgroundColor: colorHex(theme.background), paddingLeft: geometry.padding, paddingRight: geometry.padding } as const;
  const title = ` ${fitOneLine([sanitizeDisplayText(v.title)], Math.max(1, geometry.size.width - 4))} `;
  return <box border={geometry.border} borderStyle="rounded" title={title} titleAlignment="left" titleColor={theme.cyan}
    style={{ flexDirection: "column", width: geometry.size.width, height: geometry.size.height, marginTop: geometry.size.marginTop, borderColor: theme.border, backgroundColor: colorHex(theme.background) }}>
    {geometry.innerH >= 3 ? <box style={bar}><PagerHeader v={v} /></box> : null}
    <PagerContent v={v} />
    {geometry.innerH >= 2 ? <PagerFooter v={v} bar={bar} /> : null}
  </box>;
}

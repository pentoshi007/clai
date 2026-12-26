/** @jsxImportSource @opentui/react */

import { homedir } from "node:os";
import type { ReactNode } from "react";
import { detectLinks, type LinkSpan } from "../../../ui-core/rendering/link-detector.js";
import { middleClipText } from "../../../ui-core/rendering/text-width.js";
import type { Theme } from "../../../ui-core/rendering/theme.js";
import { SELECTABLE_LINE_STYLE } from "./selectable-line.js";

function resolveHref(span: LinkSpan): string | undefined {
  if (span.kind === "url") return span.value;
  const pathOnly = span.value.split(":")[0] ?? span.value;
  if (pathOnly.startsWith("/")) return `file://${pathOnly}`;
  if (pathOnly.startsWith("~/")) return `file://${homedir()}${pathOnly.slice(1)}`;
  return undefined;
}

/**
 * A clipped path stops matching the link regex, so the href has to come from
 * the unclipped text. Only whole-text links are clipped; mixed prose keeps its
 * spans and wraps as before.
 */
function clippedWholeLink(
  text: string,
  columns: number,
): { readonly display: string; readonly span: LinkSpan } | undefined {
  const spans = detectLinks(text);
  const span = spans.length === 1 ? spans[0] : undefined;
  if (!span || span.start !== 0 || span.end !== text.length) return undefined;
  const display = middleClipText(text, columns);
  return display === text ? undefined : { display, span };
}

function linkNode(span: LinkSpan, display: string, fg: string): ReactNode {
  const href = resolveHref(span);
  const key = `${span.start}-${span.end}`;
  return href
    ? <a key={key} href={href} style={{ fg }}>{display}</a>
    : <span key={key} style={{ fg }}>{display}</span>;
}

function inlineLinks(text: string, spans: readonly LinkSpan[], fg: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) nodes.push(text.slice(cursor, span.start));
    nodes.push(linkNode(span, span.value, fg));
    cursor = span.end;
  }
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return nodes;
}

function selectableStyle(rows: number | "auto"): { width: "100%"; height?: number } {
  return rows === "auto"
    ? { width: SELECTABLE_LINE_STYLE.width }
    : { ...SELECTABLE_LINE_STYLE, height: rows };
}

export function LinkableText(props: {
  text: string;
  theme: Theme;
  fg?: string;
  linkFg?: string | undefined;
  selectable?: boolean;
  rows?: number | "auto";
  wrapMode?: "none" | "char" | "word" | undefined;
  clipTo?: number | undefined;
}): ReactNode {
  const { text, theme, fg, linkFg = theme.accent, selectable = true, rows = 1, wrapMode, clipTo } = props;
  const style = {
    fg: fg ?? theme.foreground,
    ...(selectable ? selectableStyle(rows) : {}),
  };
  const clipped = clipTo === undefined ? undefined : clippedWholeLink(text, clipTo);
  if (clipped) {
    return <text selectable={selectable} wrapMode="none" style={style}>
      {linkNode(clipped.span, clipped.display || " ", linkFg)}
    </text>;
  }
  const spans = detectLinks(text);
  const options = { selectable, style, ...(wrapMode ? { wrapMode } : {}) };
  if (spans.length === 0) return <text key="plain" {...options} content={text || " "} />;
  return <text {...options}>{inlineLinks(text, spans, linkFg)}</text>;
}

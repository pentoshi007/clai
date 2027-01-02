/** @jsxImportSource @opentui/react */

import { useMemo, useRef, type ReactNode } from "react";
import { TextAttributes } from "@opentui/core";
import { useTerminalDimensionsContext } from "../../hooks/terminal-dimensions.js";
import type { ColorMode } from "../../../app/ports/terminal-port.js";
import type { AssistantItem } from "../../../ui-core/state/transcript-types.js";
import type { Theme } from "../../../ui-core/rendering/theme.js";
import {
  EMPTY_MARKDOWN_STREAM_CACHE,
  renderMarkdownStream,
  type MarkdownStreamCache,
} from "../../../ui-core/rendering/streaming-markdown.js";
import { ResponseBody, responseParts, responseWeight, type ResponsePart } from "./response-body.js";
import { ObjectRenderCache, objectIdentity } from "../../../ui-core/rendering/object-render-cache.js";
import { fitsInlineResponse, responseChunks, responseEdges } from "./response-preview.js";
import { useClickWithoutDrag } from "./use-click-without-drag.js";
import { useServices } from "../../../ui-core/react/providers.js";
import { useTranscriptField } from "../../../ui-core/react/use-transcript-meta.js";

const BODY_INDENT = 2;

const FINISHED_LINES = new ObjectRenderCache<AssistantItem, ResponsePart[]>(48 * 1024 * 1024);

function useResponseParts(item: AssistantItem, wrapWidth: number, theme: Theme, colorMode: ColorMode): ResponsePart[] | undefined {
  const cacheRef = useRef<MarkdownStreamCache<ResponsePart>>(EMPTY_MARKDOWN_STREAM_CACHE);
  return useMemo(() => {
    if (!fitsInlineResponse(item.text)) {
      cacheRef.current = EMPTY_MARKDOWN_STREAM_CACHE;
      return undefined;
    }
    const options = {
      width: wrapWidth,
      defaultFg: theme.response,
      stripOuterIndent: true,
      theme,
      colorMode,
      copyLabel: true,
    };
    const render = (source: string) => responseParts(source, options);
    const text = item.text.endsWith("\n") ? item.text.replace(/[\r\n]+$/, "") : item.text;
    if (!text) return [];
    if (!item.streaming) {
      cacheRef.current = EMPTY_MARKDOWN_STREAM_CACHE;
      return FINISHED_LINES.resolve(
        item,
        `${wrapWidth}|${colorMode}|${objectIdentity(theme)}`,
        () => render(text),
        responseWeight,
      );
    }
    const rendered = renderMarkdownStream({ text, streaming: true, options, cache: cacheRef.current }, render);
    cacheRef.current = rendered.cache;
    return rendered.lines;
  }, [item, wrapWidth, theme, colorMode]);
}

function ResponseToggle(props: { label: string; theme: Theme; onToggle: () => void }): ReactNode {
  const click = useClickWithoutDrag(props.onToggle);
  return (
    <text
      selectable={false}
      style={{ fg: props.theme.cyan }}
      onMouseDown={event => { event.stopPropagation(); click.onMouseDown(event); }}
      onMouseUp={click.onMouseUp}
      content={props.label}
    />
  );
}

function ResponsePreview(props: { text: string; theme: Theme; searchExcerpt: string | undefined; onExpand: () => void }): ReactNode {
  const { text, theme, searchExcerpt } = props;
  const { head, tail } = searchExcerpt === undefined ? responseEdges(text) : { head: searchExcerpt, tail: "" };
  return (
    <>
      {head && <text selectable wrapMode="char" content={head} style={{ fg: theme.response }} />}
      <ResponseToggle label="⋯ Large response · click to show full text" theme={theme} onToggle={props.onExpand} />
      {tail && <text selectable wrapMode="char" content={tail} style={{ fg: theme.response }} />}
    </>
  );
}

function FullResponse(props: { id: string; text: string; theme: Theme; onCollapse: () => void }): ReactNode {
  const { text, theme, onCollapse } = props;
  const chunks = useMemo(() => responseChunks(text), [text]);
  return (
    <>
      <ResponseToggle label="⋯ Full response · click to collapse" theme={theme} onToggle={onCollapse} />
      <box id={`${props.id}-full`} style={{ flexDirection: "column", width: "100%" }}>
        {chunks.map((chunk, index) => <text key={index} selectable wrapMode="word" content={chunk || " "} style={{ fg: theme.response }} />)}
      </box>
      <ResponseToggle label="⋯ End of full response · click to collapse" theme={theme} onToggle={onCollapse} />
    </>
  );
}

function LargeResponse(props: { item: AssistantItem; theme: Theme; searchExcerpt: string | undefined }): ReactNode {
  const { item, theme } = props;
  const { transcript } = useServices();
  const expanded = useTranscriptField(transcript, state => state.itemOverrides.get(item.id) === true);
  const toggle = () => transcript.toggleItemOverride(item.id, false);
  if (expanded) return <FullResponse id={item.id} text={item.text} theme={theme} onCollapse={toggle} />;
  return <ResponsePreview text={item.text} theme={theme} searchExcerpt={props.searchExcerpt} onExpand={toggle} />;
}

export function AssistantMessage(props: {
  item: AssistantItem;
  theme: Theme;
  colorMode: ColorMode;
  contentWidth?: number | undefined;
  searchExcerpt?: string | undefined;
}): ReactNode {
  const { item, theme, colorMode, contentWidth } = props;
  const { width: termWidth } = useTerminalDimensionsContext();
  const width = contentWidth ?? Math.max(40, termWidth - 8);
  const lines = useResponseParts(item, Math.max(20, width - BODY_INDENT), theme, colorMode);
  if (lines && !item.text.trim() && (item.streaming || lines.length === 0)) return null;

  return (
    <box id={item.id} style={{ flexDirection: "column", marginBottom: 1, width: "100%" }}>
      <text
        selectable={lines !== undefined}
        style={{
          fg: theme.magenta,
          attributes: TextAttributes.BOLD,
        }}
      >
        ◆ Response{item.streaming ? " …" : ""}
      </text>
      <text content=" " selectable />
      <box style={{ flexDirection: "column", paddingLeft: BODY_INDENT, width: "100%", marginBottom: 1 }}>
        {lines ? <ResponseBody parts={lines} foreground={theme.response} background={theme.background} />
          : <LargeResponse item={item} theme={theme} searchExcerpt={props.searchExcerpt} />}
      </box>
    </box>
  );
}

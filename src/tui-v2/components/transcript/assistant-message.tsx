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

const BODY_INDENT = 2;

const FINISHED_LINES = new ObjectRenderCache<AssistantItem, ResponsePart[]>(48 * 1024 * 1024);

function useResponseParts(item: AssistantItem, wrapWidth: number, theme: Theme, colorMode: ColorMode): ResponsePart[] {
  const cacheRef = useRef<MarkdownStreamCache<ResponsePart>>(EMPTY_MARKDOWN_STREAM_CACHE);
  return useMemo(() => {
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

export function AssistantMessage(props: {
  item: AssistantItem;
  theme: Theme;
  colorMode: ColorMode;
  contentWidth?: number | undefined;
}): ReactNode {
  const { item, theme, colorMode, contentWidth } = props;
  const { width: termWidth } = useTerminalDimensionsContext();
  const width = contentWidth ?? Math.max(40, termWidth - 8);
  const lines = useResponseParts(item, Math.max(20, width - BODY_INDENT), theme, colorMode);
  if (!item.text.trim() && (item.streaming || lines.length === 0)) return null;

  return (
    <box id={item.id} style={{ flexDirection: "column", marginBottom: 1, width: "100%" }}>
      <text
        selectable
        style={{
          fg: theme.magenta,
          attributes: TextAttributes.BOLD,
        }}
      >
        ◆ Response{item.streaming ? " …" : ""}
      </text>
      {}
      <text content=" " selectable />
      {lines.length > 0 ? (
        <box style={{ flexDirection: "column", paddingLeft: BODY_INDENT, width: "100%", marginBottom: 1 }}>
          <ResponseBody parts={lines} foreground={theme.response} background={theme.background} />
        </box>
      ) : null}
    </box>
  );
}

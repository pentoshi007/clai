
import { RGBA, StyledText, TextAttributes } from "@opentui/core";
import type { TextChunk } from "@opentui/core";
import { copyString } from "../../os/copy-string.js";
import { ANSI_SGR_RGB } from "../../ui-core/rendering/ansi-palette.js";

const SGR_ATTRIBUTES: Readonly<Record<number, readonly [number, boolean]>> = {
  1: [TextAttributes.BOLD, true],
  2: [TextAttributes.DIM, true],
  3: [TextAttributes.ITALIC, true],
  4: [TextAttributes.UNDERLINE, true],
  9: [TextAttributes.STRIKETHROUGH, true],
  22: [TextAttributes.BOLD | TextAttributes.DIM, false],
  23: [TextAttributes.ITALIC, false],
  24: [TextAttributes.UNDERLINE, false],
  29: [TextAttributes.STRIKETHROUGH, false],
};

function rgb(r: number, g: number, b: number): RGBA {
  return RGBA.fromInts(r, g, b, 255);
}

export interface AnsiToStyledOptions {
  readonly defaultFg?: string | RGBA | undefined;
}

function resolveColor(input: string | RGBA | undefined): RGBA | undefined {
  if (input === undefined) return undefined;
  if (typeof input === "string") {
    try {
      return RGBA.fromHex(input);
    } catch {
      return undefined;
    }
  }
  return input;
}

export function ansiToStyledText(
  input: string,
  options: AnsiToStyledOptions = {},
): StyledText {
  if (!input) {
    return new StyledText([{ __isChunk: true, text: " " }]);
  }

  const defaultFg = resolveColor(options.defaultFg);
  const chunks: TextChunk[] = [];
  let fg: RGBA | undefined;
  let bg: RGBA | undefined;
  let attributes = 0;
  let buf = "";

  const flush = (): void => {
    if (buf.length === 0) return;
    const chunk: TextChunk = { __isChunk: true, text: copyString(buf) };
    const useFg = fg ?? defaultFg;
    if (useFg) chunk.fg = useFg;
    if (bg) chunk.bg = bg;
    if (attributes) chunk.attributes = attributes;
    chunks.push(chunk);
    buf = "";
  };

  let i = 0;
  while (i < input.length) {
    if (input.charCodeAt(i) === 0x1b && input[i + 1] === "[") {
      const end = input.indexOf("m", i + 2);
      if (end === -1) {
        buf += input[i];
        i++;
        continue;
      }
      flush();
      const body = input.slice(i + 2, end);
      i = end + 1;
      const parts = body.length === 0 ? [0] : body.split(";").map((p) => Number(p));
      applySgr(parts, {
        setFg: (c) => {
          fg = c;
        },
        setBg: (c) => {
          bg = c;
        },
        clearFg: () => {
          fg = undefined;
        },
        clearBg: () => {
          bg = undefined;
        },
        setAttribute: (mask, on) => {
          attributes = on ? attributes | mask : attributes & ~mask;
        },
        reset: () => {
          fg = undefined;
          bg = undefined;
          attributes = 0;
        },
      });
      continue;
    }
    buf += input[i];
    i++;
  }
  flush();

  if (chunks.length === 0) {
    return new StyledText([{ __isChunk: true, text: " " }]);
  }
  return new StyledText(chunks);
}

interface SgrSink {
  setFg(c: RGBA): void;
  setBg(c: RGBA): void;
  clearFg(): void;
  clearBg(): void;
  setAttribute(mask: number, on: boolean): void;
  reset(): void;
}

function applySgr(parts: number[], sink: SgrSink): void {
  let i = 0;
  while (i < parts.length) {
    const code = parts[i] ?? 0;
    if (code === 0) {
      sink.reset();
      i++;
      continue;
    }
    const attribute = SGR_ATTRIBUTES[code];
    if (attribute) {
      sink.setAttribute(...attribute);
      i++;
      continue;
    }
    if (code === 39) {
      sink.clearFg();
      i++;
      continue;
    }
    if (code === 49) {
      sink.clearBg();
      i++;
      continue;
    }
    if (code === 38 || code === 48) {
      const isFg = code === 38;
      const mode = parts[i + 1];
      if (mode === 2 && i + 4 < parts.length) {
        const r = parts[i + 2] ?? 0;
        const g = parts[i + 3] ?? 0;
        const b = parts[i + 4] ?? 0;
        const color = rgb(r, g, b);
        if (isFg) sink.setFg(color);
        else sink.setBg(color);
        i += 5;
        continue;
      }
      if (mode === 5 && i + 2 < parts.length) {
        const idx = parts[i + 2] ?? 0;
        const color = RGBA.fromIndex(idx);
        if (isFg) sink.setFg(color);
        else sink.setBg(color);
        i += 3;
        continue;
      }
      i++;
      continue;
    }
    const foreground = ANSI_SGR_RGB[code];
    if (foreground) {
      sink.setFg(rgb(...foreground));
      i++;
      continue;
    }
    const background = (code >= 40 && code <= 47) || (code >= 100 && code <= 107) ? ANSI_SGR_RGB[code - 10] : undefined;
    if (background) {
      sink.setBg(rgb(...background));
      i++;
      continue;
    }
    i++;
  }
}

import { alignAnsiStyles, graphemes, renderColumns } from "../text-width.js";

const SGR = /\x1b\[[0-9;]*m/g;
const WORD_PART = /\x1b\[[0-9;]*m|[^\x1b]+|\x1b/g;
const ATTRIBUTE_CLOSES: Readonly<Record<number, readonly number[]>> = {
  22: [1, 2],
  23: [3],
  24: [4],
  29: [9],
};

interface Style {
  readonly attributes: Set<number>;
  fg: string;
  bg: string;
}

function applyAttribute(style: Style, code: number): void {
  if (code === 0) {
    style.attributes.clear();
    style.fg = "";
    style.bg = "";
    return;
  }
  if ((code >= 1 && code <= 4) || code === 9) style.attributes.add(code);
  for (const attribute of ATTRIBUTE_CLOSES[code] ?? []) style.attributes.delete(attribute);
}

function isPaletteColor(code: number, base: number): boolean {
  return (code >= base && code < base + 8) || (code >= base + 60 && code < base + 68);
}

function applyColor(style: Style, code: number): boolean {
  if (code === 39 || isPaletteColor(code, 30)) {
    style.fg = code === 39 ? "" : `\x1b[${code}m`;
    return true;
  }
  if (code === 49 || isPaletteColor(code, 40)) {
    style.bg = code === 49 ? "" : `\x1b[${code}m`;
    return true;
  }
  return false;
}

function applyStyle(style: Style, sequence: string): void {
  const codes = sequence.slice(2, -1).split(";").map(Number);
  for (let i = 0; i < codes.length; i += 1) {
    const code = codes[i]!;
    if (code !== 38 && code !== 48) {
      if (!applyColor(style, code)) applyAttribute(style, code);
      continue;
    }
    const mode = codes[i + 1];
    const args = mode === 2 ? 4 : mode === 5 ? 2 : 0;
    if (args === 0 || i + args >= codes.length) continue;
    style[code === 38 ? "fg" : "bg"] = `\x1b[${codes.slice(i, i + args + 1).join(";")}m`;
    i += args;
  }
}

function* wordParts(word: string): Generator<string> {
  for (const [part] of word.matchAll(WORD_PART)) {
    if (part.startsWith("\x1b")) yield part;
    else if (/^[ -~]+$/.test(part)) yield* part;
    else for (const { segment } of graphemes.segment(part)) yield segment;
  }
}

export function wrapAnsiLine(source: string, maxWidth: number): string[] {
  const width = Math.max(1, Math.floor(maxWidth));
  const text = alignAnsiStyles(source.replaceAll("\t", "    "));
  if (renderColumns(text) <= width) return [text];

  const lines: string[] = [];
  const style: Style = { attributes: new Set(), fg: "", bg: "" };
  let line = "";
  let used = 0;
  let gap = "";
  let gapWidth = 0;

  const flush = (): void => {
    const attributes = Array.from(style.attributes, code => `\x1b[${code}m`).join("");
    const reopen = attributes + style.fg + style.bg;
    lines.push(reopen ? `${line}\x1b[0m` : line);
    line = reopen;
    used = 0;
  };

  const write = (value: string, columns: number): void => {
    if (used > 0 && used + columns > width) flush();
    line += value;
    used += columns;
    if (value.includes("\x1b")) {
      for (const [sequence] of value.matchAll(SGR)) applyStyle(style, sequence);
    }
  };

  for (const [word] of text.matchAll(/ +|[^ ]+/g)) {
    const columns = renderColumns(word);
    if (word.startsWith(" ") || columns === 0) {
      gap += word;
      gapWidth += columns;
      continue;
    }
    if (used > 0 && used + gapWidth + columns > width) flush();
    if (used > 0) write(gap, gapWidth);
    else write(gap.replace(/ +/g, ""), 0);
    gap = "";
    gapWidth = 0;
    if (columns <= width) write(word, columns);
    else for (const part of wordParts(word)) write(part, renderColumns(part));
  }
  if (used > 0) {
    write(gap.replace(/ +/g, ""), 0);
    flush();
  }
  return lines.length > 0 ? lines : [" ".repeat(width)];
}

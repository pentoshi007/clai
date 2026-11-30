import { sealStyle, tokenize } from "./ansi-text.js";

const FULL_RESET = /^\x1b\[0*m$/;
const SGR = /^\x1b\[[\d;:]*m$/;

export interface StyleMarks {
  readonly open: string;
  readonly close: string;
}

export interface StyledRange {
  readonly start: number;
  readonly end: number;
  readonly marks: StyleMarks;
}

export function sampleMarks(paint: (text: string) => string): StyleMarks | undefined {
  const [open = "", close = ""] = paint("\u0000").split("\u0000");
  return open ? { open, close } : undefined;
}

export function paintStyledRanges(styled: string, ranges: readonly StyledRange[]): string {
  if (ranges.length === 0) return sealStyle(styled);
  let out = "";
  let position = 0;
  let range = 0;
  let open: StyleMarks | undefined;
  let replay = "";
  for (const token of tokenize(styled)) {
    if (token.kind === "escape") {
      out += token.value;
      if (SGR.test(token.value)) {
        replay = FULL_RESET.test(token.value) ? "" : `${replay}${token.value}`;
        if (open) out += open.open;
      }
      continue;
    }
    let text = token.value;
    while (text.length > 0) {
      while (range < ranges.length && ranges[range]!.end <= position) range += 1;
      const current = ranges[range];
      if (open && (!current || position < current.start || position >= current.end)) {
        out += `${open.close}${replay}`;
        open = undefined;
      }
      if (!open && current && position >= current.start && position < current.end) {
        open = current.marks;
        out += open.open;
      }
      const boundary = open ? current!.end : current ? current.start : position + text.length;
      const take = Math.max(1, Math.min(text.length, boundary - position));
      out += text.slice(0, take);
      text = text.slice(take);
      position += take;
    }
  }
  if (open) out += open.close;
  return sealStyle(out);
}

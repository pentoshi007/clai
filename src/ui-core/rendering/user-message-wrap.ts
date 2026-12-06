import { forEachWrappedLine } from "./text-format.js";

export const USER_MESSAGE_CHROME_COLS = 10;
export const USER_COLLAPSE_ROWS = 6;

export function layoutUserPrompt(
  text: string,
  contentWidth: number,
  chromeCols = USER_MESSAGE_CHROME_COLS,
  expanded = false,
): { lines: string[]; totalRows: number } {
  const lines: string[] = [];
  let totalRows = 0;
  forEachWrappedLine(text, Math.max(12, contentWidth - chromeCols), (start, end) => {
    totalRows += 1;
    if (expanded || totalRows <= USER_COLLAPSE_ROWS) lines.push(text.slice(start, end));
  });
  if (!expanded && totalRows > USER_COLLAPSE_ROWS) lines.pop();
  return { lines, totalRows };
}

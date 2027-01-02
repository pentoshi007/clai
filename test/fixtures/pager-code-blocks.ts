export const TEXT_BLOCK = [
  "text block line one",
  "    indented(call, with, many, args, that, keep, going, and, going, forever)",
  "",
  "https://example.com/some/really/long/path/to/resource?with=query&and=more&params=values",
].join("\n");

export const BARE_BLOCK = "unlabelled fence body\nsecond bare line";

export const SHELL_BLOCK = "npm install --save-dev typescript\nnpm test";

export const PAGER_MARKDOWN = [
  "# Pager notes",
  "",
  "Intro paragraph.",
  "",
  "```text",
  TEXT_BLOCK,
  "```",
  "",
  "```",
  BARE_BLOCK,
  "```",
  "",
  "```bash",
  SHELL_BLOCK,
  "```",
  "",
  "Outro paragraph.",
].join("\n");

export function copyTabs(lines: readonly string[]): { readonly row: number; readonly column: number }[] {
  return lines.flatMap((line, row) => line.includes("╭") && line.includes(" copy ") ? [{ row, column: line.indexOf(" copy ") + 2 }] : []);
}

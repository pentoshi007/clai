export const labelLetters = (label: string): readonly string[] => label.match(/\d+|[a-z]/g) ?? [];

const inner = (row: string | undefined): string => (row ?? "").replaceAll("│", "").trim();

export function labelRow(rail: readonly string[], label: string): number {
  const letters = labelLetters(label);
  return rail.findIndex((_, row) => letters.every((letter, offset) => inner(rail[row + offset]) === letter));
}

export function closeRow(rail: readonly string[], label: string): number {
  const row = labelRow(rail, label);
  return row < 0 ? row : rail.findIndex((line, index) => index > row && line.includes("✖"));
}

import { renderColumns } from "./text-width.js";

export const VIEW_FULL_CHORD = "f2";
export const VIEW_FULL_HINT = "F2 view full";

const LABELS = ["[ view full · F2 ]", "[ view full ]", "[view]"] as const;

export function viewFullLabel(width: number, options: { readonly chord?: boolean } = {}): string {
  const labels = options.chord ? LABELS : LABELS.slice(1);
  return labels.find((label) => renderColumns(label) <= width) ?? "";
}

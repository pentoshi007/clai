export type DeletionUnit = "character" | "word" | "line";

const DELETION_CHORDS: Readonly<Record<string, DeletionUnit>> = {
  backspace: "character",
  "shift+backspace": "character",
  "alt+backspace": "word",
  "alt+shift+backspace": "word",
  "ctrl+alt+backspace": "word",
  "ctrl+w": "word",
  "ctrl+u": "line",
  "ctrl+backspace": "line",
  "meta+backspace": "line",
  "super+backspace": "line",
};

const LAST_WORD = /[\p{L}\p{N}\p{M}_]*[^\p{L}\p{N}\p{M}_]*$/u;

const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });

export function deletionUnit(chord: string): DeletionUnit | undefined {
  return Object.hasOwn(DELETION_CHORDS, chord) ? DELETION_CHORDS[chord] : undefined;
}

function lastGraphemeStart(text: string): number {
  let start = 0;
  for (const part of segmenter.segment(text)) start = part.index;
  return start;
}

export function deletionStart(text: string, unit: DeletionUnit): number {
  if (unit === "line") return 0;
  if (unit === "word") return text.search(LAST_WORD);
  return lastGraphemeStart(text);
}

export function draftAfterDeletion(draft: string, chord: string): string | undefined {
  const unit = deletionUnit(chord);
  return unit && draft.slice(0, deletionStart(draft, unit));
}

import { layoutWidth } from "../render/measure.js";

export type WrapJoint = "" | " " | "\n";

const CONTEXT_CHARS = 40;
const MAX_SOURCE_CHARS = 512 * 1024;

export function softWrapJoint(
  row: string,
  next: string,
  width: number,
  source: string | undefined,
): WrapJoint {
  if (!source || source.length > MAX_SOURCE_CHARS) return "\n";
  const before = row.trimEnd();
  const after = next.trim();
  const [firstWord = ""] = after.split(/\s/, 1);
  if (before === "" || firstWord === "") return "\n";
  const remaining = width - layoutWidth(before);
  if (layoutWidth(firstWord) < remaining) return "\n";
  const tail = before.trimStart().slice(-CONTEXT_CHARS);
  const head = after.slice(0, CONTEXT_CHARS);
  if (layoutWidth(firstWord) > remaining && source.includes(`${tail}${head}`)) return "";
  return source.includes(`${tail} ${head}`) ? " " : "\n";
}

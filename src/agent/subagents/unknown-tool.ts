import type { ToolResult } from "../../types.js";
import { retiredToolGuidance } from "../../tools/retired-tools.js";

const MAX_SUGGESTION_DISTANCE = 2;

const compactName = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, "");

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const substitution = previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1);
      current.push(Math.min(previous[j]! + 1, current[j - 1]! + 1, substitution));
    }
    previous = current;
  }
  return previous[b.length]!;
}

export function closestToolName(name: string, offered: readonly string[]): string | undefined {
  const target = compactName(name);
  let best: { readonly name: string; readonly distance: number } | undefined;
  for (const candidate of offered) {
    const distance = editDistance(target, compactName(candidate));
    if (distance <= MAX_SUGGESTION_DISTANCE && distance < (best?.distance ?? Infinity)) best = { name: candidate, distance };
  }
  return best?.name;
}

export function unknownToolResult(name: string, offered: ReadonlySet<string>): ToolResult {
  const names = [...offered].sort();
  const closest = closestToolName(name, names);
  const guidance = retiredToolGuidance(name);
  const hint = guidance ? ` ${guidance}` : closest ? ` Did you mean ${closest}?` : "";
  return { ok: false, exitCode: 1, output: `Tool denied: ${name} is not one of this subagent's tools.${hint} Use one of: ${names.join(", ")}.` };
}

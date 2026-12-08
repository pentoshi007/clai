import type { SubagentRun } from "./types.js";

export const TOOL_ACTIVITY_LIMIT = 24;
export const TOOL_ACTIVITY_CHARS = 1024;

export function excerpt(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const tail = Math.floor(maxChars / 4);
  return `${text.slice(0, maxChars - tail - 3)}\n…\n${text.slice(-tail)}`;
}

export function recentToolExchanges(run: SubagentRun, limit: number): readonly { call?: string; response?: string }[] {
  const events = run.toolActivity ?? run.events.filter((entry) => entry.kind === "tool").map((entry) => entry.text);
  const exchanges: { call?: string; response?: string }[] = [];
  for (const text of events.slice(-TOOL_ACTIVITY_LIMIT)) {
    const last = exchanges.at(-1);
    if (text.startsWith("Calling ")) exchanges.push({ call: excerpt(text, 240) });
    else if (last?.call && last.response === undefined) last.response = excerpt(text, 400);
    else exchanges.push({ response: excerpt(text, 400) });
  }
  return exchanges.slice(-Math.min(limit, 10));
}

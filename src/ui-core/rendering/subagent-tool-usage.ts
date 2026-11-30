import { formatToolArgs } from "../../agent/parser/arg-formatting.js";
import { redactSecrets } from "../../llm/provider.js";
import { sanitizeDisplayText } from "./sanitize-display.js";
import { presentFsReadArgs } from "./tool-presenter.js";
import { toolUsageLabel } from "./tool-usage-label.js";

export interface SubagentReadTarget {
  readonly path: string;
  readonly ok?: boolean | undefined;
}

export interface SubagentToolCall {
  readonly name: string;
  readonly label: string;
  readonly input: string;
  readonly reads?: readonly SubagentReadTarget[] | undefined;
}

const INPUT_UNAVAILABLE = "[input unavailable]";

function batchInput(args: Record<string, unknown>): string {
  const calls = Array.isArray(args.calls) ? args.calls : [];
  const labels = calls.flatMap((call: unknown) => {
    if (!call || typeof call !== "object" || !("name" in call) || typeof call.name !== "string") return [];
    return [toolUsageLabel(call.name)];
  });
  return `${calls.length} call(s)${labels.length ? `: ${labels.slice(0, 4).join(", ")}${labels.length > 4 ? ", …" : ""}` : ""}`;
}

export function subagentToolCall(text: string): SubagentToolCall | undefined {
  const match = /^Calling ([\w.-]+):\s*([\s\S]*)$/.exec(text);
  if (!match) return undefined;
  const name = match[1]!;
  const label = toolUsageLabel(name);
  let parsed: unknown;
  try { parsed = JSON.parse(match[2]!); } catch { return { name, label, input: INPUT_UNAVAILABLE }; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { name, label, input: INPUT_UNAVAILABLE };
  const args = parsed as Record<string, unknown>;
  const display = sanitizeDisplayText(redactSecrets(name === "tool.batch" ? batchInput(args) : formatToolArgs({ name, args })));
  if (name === "fs.read") {
    const read = presentFsReadArgs(display);
    return { name, label, input: "", reads: (read.files ?? [read]).filter((file) => file.path).map((file) => ({ path: file.path })) };
  }
  const first = display.split("\n", 1)[0]?.trim() ?? "";
  return { name, label, input: `${first}${display.includes("\n") ? " …" : ""}` };
}

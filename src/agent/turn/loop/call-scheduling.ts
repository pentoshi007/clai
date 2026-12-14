import type { ToolCall, ToolDefinition } from "../../../types.js";
import type { BoundCall } from "../contracts.js";
import { PARALLEL_SAFE_TOOLS } from "../../../tools/registry.js";
import { foregroundShellSegments, isReadOnlyShellCall } from "../../../tools/read-only-shell.js";

const SCHEDULABLE = new Set([
  "shell.exec", "http.fetch", "web.fetch", "web.search", "image.view", "image.ocr", "pdf.read",
  "fs.read", "fs.write", "fs.writeMany", "fs.edit", "fs.replaceLines", "fs.append", "fs.delete",
]);

export function withCallScheduling(definition: ToolDefinition): ToolDefinition {
  if (!SCHEDULABLE.has(definition.name)) return definition;
  const { parameters } = definition;
  const after = { type: "array", items: { type: "integer", minimum: 1 } };
  return { ...definition, parameters: { ...parameters, properties: { ...parameters.properties, after } } };
}

function prerequisiteNumbers(
  after: unknown, callNumber: number, slots?: readonly (ToolCall | undefined)[],
): BoundCall["prerequisites"] {
  if (!Array.isArray(after)) return "invalid";
  const numbers = new Set<number>();
  for (const position of after) {
    if (typeof position !== "number" || !Number.isInteger(position) || position < 1 || position >= callNumber) return "invalid";
    if (slots && !slots[position - 1]) return "invalid";
    numbers.add(position);
  }
  return [...numbers];
}

export function bindSchedule(bound: BoundCall, slots?: readonly (ToolCall | undefined)[]): BoundCall {
  const { name, args } = bound.call;
  if (!SCHEDULABLE.has(name) || !Object.hasOwn(args, "after")) return bound;
  const { after, ...inputs } = args;
  const prerequisites = prerequisiteNumbers(after, bound.callNumber, slots);
  return { ...bound, call: { name, args: inputs }, prerequisites };
}

function canShareShell(call: ToolCall, binding: BoundCall | undefined): boolean {
  if (!Array.isArray(binding?.prerequisites)) return isReadOnlyShellCall(call);
  const segments = foregroundShellSegments(call);
  return segments.length > 0 && segments.every(({ words }) =>
    !/(?:^|[/\\])(?:sudo|doas)(?:\.exe)?$/i.test(words[0]!.value),
  );
}

export function canShareBatch(call: ToolCall, binding: BoundCall | undefined): boolean {
  if (call.name === "shell.exec") return canShareShell(call, binding);
  if (call.name === "http.fetch") return /^(GET|HEAD)$/i.test(String(call.args.method ?? "GET"));
  return PARALLEL_SAFE_TOOLS.has(call.name);
}

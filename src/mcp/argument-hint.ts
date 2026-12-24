import { compactToolSchema } from "./schema-compact.js";
import type { McpToolMetadata } from "./types.js";

export interface McpFailureContext {
  readonly tool: McpToolMetadata;
  readonly args: Readonly<Record<string, unknown>>;
  readonly output: string;
}

export type McpFailureHint = (context: McpFailureContext) => string | undefined;

const MAX_LISTED_ARGUMENTS = 24;
const ARGUMENT_REJECTION =
  /unrecognized keys?|unknown (?:argument|key|parameter|property)|additional propert|invalid arguments|input validation|invalid input|missing required|required property/i;

export function isArgumentRejection(output: string): boolean {
  return ARGUMENT_REJECTION.test(output);
}

export function argumentHint(tool: McpToolMetadata): string {
  const { inputSchema, canonicalName } = tool;
  const required = new Set(inputSchema.required ?? []);
  const names = [...new Set([...required, ...Object.keys(inputSchema.properties)])];
  const schema = JSON.stringify(compactToolSchema(inputSchema));
  const details = schema.length <= 1_200 ? `args=${schema}` : `Read mcp.tools query=${JSON.stringify(canonicalName)} for exact types.`;
  if (!names.length) {
    const simple = Object.keys(inputSchema).every(key => ["type", "properties", "required"].includes(key));
    return simple ? `${canonicalName} takes no arguments.` : `Check ${canonicalName}: ${details}`;
  }
  const listed = names.slice(0, MAX_LISTED_ARGUMENTS).map(name => required.has(name) ? `${name} (required)` : name);
  const rest = names.length > MAX_LISTED_ARGUMENTS ? `, … ${names.length - MAX_LISTED_ARGUMENTS} more` : "";
  return `Accepted arguments for ${canonicalName}: ${listed.join(", ")}${rest}. ${details}`;
}

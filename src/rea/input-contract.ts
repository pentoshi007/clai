import { argumentHint } from "../mcp/argument-hint.js";
import type { McpToolMetadata } from "../mcp/types.js";

const IDENTIFIER = /^[a-zA-Z0-9_.-]{1,64}$/;
const MAX_ISSUES = 4;

function label(key: string): string {
  return IDENTIFIER.test(key) ? key : "<field>";
}

function fieldMismatch(schema: unknown, value: unknown): string | undefined {
  if (typeof schema !== "object" || schema === null) return undefined;
  if ("type" in schema) {
    const type = schema.type;
    if ((type === "string" || type === "boolean" || type === "number") && typeof value !== type) return type;
    if (type === "integer" && !Number.isInteger(value)) return type;
    if (type === "array" && !Array.isArray(value)) return type;
    if (type === "object" && (value === null || typeof value !== "object" || Array.isArray(value))) return type;
  }
  if (typeof value === "number") {
    if ("minimum" in schema && typeof schema.minimum === "number" && value < schema.minimum) return `at least ${schema.minimum}`;
    if ("maximum" in schema && typeof schema.maximum === "number" && value > schema.maximum) return `at most ${schema.maximum}`;
  }
  if (Array.isArray(value)) {
    if ("minItems" in schema && typeof schema.minItems === "number" && value.length < schema.minItems) return `at least ${schema.minItems} items`;
    if ("maxItems" in schema && typeof schema.maxItems === "number" && value.length > schema.maxItems) return `at most ${schema.maxItems} items`;
  }
  if (value === "" && "minLength" in schema && schema.minLength === 1) return "a non-empty string";
  if (!("enum" in schema) || !Array.isArray(schema.enum) || schema.enum.includes(value)) return undefined;
  if (!schema.enum.every((item): item is string => typeof item === "string" && IDENTIFIER.test(item))) return undefined;
  const choices = schema.enum.join("|");
  return choices.length <= 64 ? choices : "a schema enum value";
}

export function reaInputIssue(tool: McpToolMetadata, args: Record<string, unknown>, needsOpenTarget: boolean): string | undefined {
  const schema = tool.inputSchema;
  if (schema.additionalProperties !== false) return undefined;
  const issues = (schema.required ?? []).filter(key => !Object.hasOwn(args, key)).slice(0, MAX_ISSUES).map(key => `missing ${label(key)}`);
  for (const [key, value] of Object.entries(args)) {
    if (issues.length >= MAX_ISSUES) break;
    if (!Object.hasOwn(schema.properties, key)) {
      if (!schema.patternProperties) issues.push(`unknown ${label(key)}${key === "path" && needsOpenTarget ? " (use the target from open_binary)" : ""}`);
      continue;
    }
    const expected = fieldMismatch(schema.properties[key], value);
    if (expected) issues.push(`${label(key)} expects ${expected}`);
  }
  return issues.length ? `${argumentHint(tool)}\nNot sent: ${issues.join("; ")}.` : undefined;
}

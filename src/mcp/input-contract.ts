import { argumentHint } from "./argument-hint.js";
import type { McpToolMetadata } from "./types.js";

const IDENTIFIER = /^[a-zA-Z0-9_.-]{1,64}$/;
const MAX_ISSUES = 4;

function label(key: string): string {
  return IDENTIFIER.test(key) ? key : "<field>";
}

function matchesType(type: unknown, value: unknown): boolean {
  if (type === "string" || type === "boolean" || type === "number") return typeof value === type;
  if (type === "integer") return Number.isInteger(value);
  if (type === "array") return Array.isArray(value);
  if (type === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  if (type === "null") return value === null;
  return true;
}

function rangeIssue(value: number, minimum: unknown, maximum: unknown, units = ""): string | undefined {
  if (typeof minimum === "number" && value < minimum) return `at least ${minimum}${units}`;
  if (typeof maximum === "number" && value > maximum) return `at most ${maximum}${units}`;
}

function boundsIssue(schema: Record<string, unknown>, value: unknown): string | undefined {
  if (typeof value === "number") return rangeIssue(value, schema.minimum, schema.maximum);
  if (Array.isArray(value)) return rangeIssue(value.length, schema.minItems, schema.maxItems, " items");
  if (typeof value !== "string") return;
  if (!value && schema.minLength === 1) return "a non-empty string";
  if (schema.minLength === undefined && schema.maxLength === undefined) return;
  return rangeIssue([...value].length, schema.minLength, schema.maxLength, " characters");
}

function enumIssue(values: readonly unknown[], value: unknown): string | undefined {
  if (values.includes(value)) return;
  if (values.some(item => typeof item === "object" && item !== null)) return;
  if (!values.every((item): item is string => typeof item === "string" && IDENTIFIER.test(item))) return "a schema enum value";
  const choices = values.join("|");
  return choices.length <= 64 ? choices : "a schema enum value";
}

function fieldMismatch(field: unknown, value: unknown): string | undefined {
  if (typeof field !== "object" || field === null || "$ref" in field) return;
  const schema = field as Record<string, unknown>;
  if (schema.nullable === true && value === null) return;
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (!types.some(type => matchesType(type, value))) return types.join("|");
  const invalid = Array.isArray(schema.enum) ? enumIssue(schema.enum, value) : undefined;
  return invalid ?? boundsIssue(schema, value);
}

function propertyIssue(tool: McpToolMetadata, key: string, value: unknown, needsOpenTarget: boolean): string | undefined {
  const schema = tool.inputSchema;
  if (Object.hasOwn(schema.properties, key)) {
    const expected = fieldMismatch(schema.properties[key], value);
    return expected ? `${label(key)} expects ${expected}` : undefined;
  }
  if (schema.additionalProperties !== false || schema.patternProperties) return;
  const hint = key === "path" && needsOpenTarget ? " (use the target from open_binary)" : "";
  return `unknown ${label(key)}${hint}`;
}

export function inputIssue(tool: McpToolMetadata, args: Record<string, unknown>, needsOpenTarget: boolean): string | undefined {
  const schema = tool.inputSchema;
  if (schema.$ref) return;
  const issues = (schema.required ?? []).filter(key => !Object.hasOwn(args, key)).slice(0, MAX_ISSUES).map(key => `missing ${label(key)}`);
  for (const [key, value] of Object.entries(args)) {
    if (issues.length >= MAX_ISSUES) break;
    const issue = propertyIssue(tool, key, value, needsOpenTarget);
    if (issue) issues.push(issue);
  }
  return issues.length ? `${argumentHint(tool)}\nNot sent: ${issues.join("; ")}.` : undefined;
}

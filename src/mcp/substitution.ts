import type { McpInputDefinition } from "./types.js";

export interface McpSubstitutionContext {
  readonly workspaceFolder?: string | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly inputs: ReadonlyMap<string, McpInputDefinition>;
  readonly values?: Readonly<Record<string, string>> | undefined;
  readonly onReference?: (key: string, available: boolean) => void;
}

export interface McpSubstitutionResult {
  readonly value: string;
  readonly secretValues: readonly string[];
  readonly missing: readonly string[];
}

const VARIABLE_PATTERN = /\$\{([^}]+)\}/g;

const MAX_RESOLUTION_DEPTH = 8;

function referenceValue(key: string, context: McpSubstitutionContext) {
  const id = key.slice(key.indexOf(":") + 1);
  const input = key.startsWith("input:") ? context.inputs.get(id) : undefined;
  const fromEnvironment = key.startsWith("env:") || input;
  const fallback = fromEnvironment && Object.hasOwn(context.env, id) ? context.env[id] : undefined;
  const value = context.values?.[key] ?? fallback;
  context.onReference?.(key, Boolean(value || input?.default));
  return { input, value };
}

function resolveReference(
  key: string,
  context: McpSubstitutionContext,
  depth: number,
  secretSink: Set<string>,
  missingSink: Set<string>,
): string {
  const { input, value } = referenceValue(key, context);
  if (value) {
    secretSink.add(value);
    return value;
  }
  if (input?.default !== undefined) {
    const resolved = resolveTemplate(input.default, context, depth + 1, secretSink, missingSink);
    if (input.password && resolved) secretSink.add(resolved);
    return resolved;
  }
  missingSink.add(`\${${key}}`);
  return "";
}

function resolveToken(
  token: string,
  context: McpSubstitutionContext,
  depth: number,
  secretSink: Set<string>,
  missingSink: Set<string>,
): string {
  const trimmed = token.trim();
  if (trimmed === "workspaceFolder" && context.workspaceFolder) {
    context.onReference?.(trimmed, true);
    return context.workspaceFolder;
  }
  const reference = /^(env[:.]|input:)(.+)$/.exec(trimmed);
  if (reference) {
    const key = reference[1]!.replace(".", ":") + reference[2]!.trim();
    return resolveReference(key, context, depth, secretSink, missingSink);
  }
  missingSink.add(`\${${trimmed}}`);
  return "";
}

function resolveTemplate(
  template: string,
  context: McpSubstitutionContext,
  depth: number,
  secretSink: Set<string>,
  missingSink: Set<string>,
): string {
  if (depth > MAX_RESOLUTION_DEPTH) {
    missingSink.add("cyclic or too deeply nested input default");
    return "";
  }
  return template.replace(VARIABLE_PATTERN, (_full, token: string) =>
    resolveToken(token, context, depth, secretSink, missingSink),
  );
}

export function substituteVariables(
  template: string,
  context: McpSubstitutionContext,
): McpSubstitutionResult {
  const secretSink = new Set<string>();
  const missingSink = new Set<string>();
  const value = resolveTemplate(template, context, 0, secretSink, missingSink);
  return {
    value,
    secretValues: [...secretSink],
    missing: [...missingSink],
  };
}

export function buildInputMap(
  inputs: readonly McpInputDefinition[] | undefined,
): Map<string, McpInputDefinition> {
  const map = new Map<string, McpInputDefinition>();
  for (const input of inputs ?? []) {
    if (input && typeof input.id === "string" && input.id.length > 0) {
      map.set(input.id, input);
    }
  }
  return map;
}

function inputDefinition(raw: Record<string, unknown>): McpInputDefinition[] {
  if (typeof raw.id !== "string" || !raw.id.trim()) return [];
  const options = Array.isArray(raw.options) ? raw.options.flatMap(inputOption) : undefined;
  return [{
    id: raw.id.trim(),
    type: typeof raw.type === "string" ? raw.type : undefined,
    description: typeof raw.description === "string" ? raw.description : undefined,
    default: typeof raw.default === "string" ? raw.default : undefined,
    password: typeof raw.password === "boolean" ? raw.password : undefined,
    options,
  }];
}

function inputOption(option: unknown): string[] {
  if (typeof option === "string") return [option];
  if (option && typeof option === "object" && "value" in option && typeof option.value === "string") return [option.value];
  return [];
}

export function readInputs(root: unknown): McpInputDefinition[] {
  if (!root || typeof root !== "object" || !("inputs" in root) || !Array.isArray(root.inputs)) return [];
  return root.inputs.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    return inputDefinition(entry as Record<string, unknown>);
  });
}

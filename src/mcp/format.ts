import { MCP_SOURCE_LABELS } from "./types.js";
import type {
  McpDiscoveryResult,
  McpServerConfig,
  McpServerDefinition,
  McpServerStatus,
  McpSnapshot,
  McpToolDescriptor,
  McpToolMetadata,
} from "./types.js";

const SECRET_MASK = "***";

export function redactSecrets(text: string, secretValues: readonly string[]): string {
  let out = text;
  for (const secret of secretValues) {
    if (secret.length === 0) continue;
    out = out.split(secret).join(SECRET_MASK);
  }
  return out;
}

const DOCUMENTATION_FIELDS = new Set(["title", "description", "examples", "example", "default", "$comment"]);

const SCHEMA_MAPS = new Set(["properties", "patternProperties", "definitions", "$defs", "dependentSchemas"]);

function redactSchemaDocs(schema: Readonly<Record<string, unknown>>, secrets: readonly string[]) {
  const visit = (value: unknown, prose: boolean, map: boolean): unknown => {
    if (typeof value === "string" && prose) return redactSecrets(value, secrets);
    if (Array.isArray(value)) return value.map(item => visit(item, prose, false));
    if (typeof value !== "object" || value === null) return value;
    return fields(value, prose, map);
  };
  const fields = (object: object, prose: boolean, map: boolean): Record<string, unknown> =>
    Object.fromEntries(Object.entries(object).map(([key, value]) => [
      key, visit(value, prose || (!map && DOCUMENTATION_FIELDS.has(key)), !map && SCHEMA_MAPS.has(key)),
    ]));
  return fields(schema, false, false);
}

export function redactToolDocumentation(tool: McpToolDescriptor, secrets: readonly string[]): McpToolDescriptor {
  if (!secrets.length) return tool;
  const title = tool.annotations?.title;
  return {
    ...tool,
    ...(tool.description ? { description: redactSecrets(tool.description, secrets) } : {}),
    ...(tool.title ? { title: redactSecrets(tool.title, secrets) } : {}),
    ...(title ? { annotations: { ...tool.annotations, title: redactSecrets(title, secrets) } } : {}),
    ...(tool.inputSchema ? { inputSchema: redactSchemaDocs(tool.inputSchema, secrets) } : {}),
  };
}

export interface DisplayServerConfig {
  readonly transport: McpServerConfig["transport"];
  readonly command?: string | undefined;
  readonly args?: readonly string[] | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly cwd?: string | undefined;
  readonly url?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

export function redactServerConfig(definition: McpServerDefinition): DisplayServerConfig {
  const config = definition.config;
  const secrets = definition.secretValues;
  if (config.transport === "stdio") {
    const env: Record<string, string> = {};
    for (const key of Object.keys(config.env)) env[key] = SECRET_MASK;
    return {
      transport: "stdio",
      command: redactSecrets(config.command, secrets),
      args: config.args.map((arg) => redactSecrets(arg, secrets)),
      env,
      ...(config.cwd !== undefined ? { cwd: redactSecrets(config.cwd, secrets) } : {}),
    };
  }
  const headers: Record<string, string> = {};
  for (const key of Object.keys(config.headers)) headers[key] = SECRET_MASK;
  return {
    transport: config.transport,
    url: redactSecrets(config.url, secrets),
    headers,
  };
}

export function serverChoices(snapshot: McpSnapshot): readonly McpServerStatus[] {
  return [...snapshot.statuses, ...(snapshot.available ?? [])];
}

function riskLabel(tool: McpToolMetadata): string {
  if (tool.risk === "safe") return "safe";
  if (tool.destructive) return "confirm/destructive";
  return "confirm";
}

export function formatToolLine(tool: McpToolMetadata): string {
  const summary = tool.description.trim().split("\n")[0]?.trim() ?? "";
  return `  ${tool.canonicalName} [${riskLabel(tool)}]${summary ? `\n      ${summary}` : ""}`;
}

export function formatStatusLine(status: McpServerStatus): string {
  const info = status.serverInfo ? ` (${status.serverInfo.name} ${status.serverInfo.version})` : "";
  return [
    `${status.name} · ${status.status} · ${status.toolCount} tool${status.toolCount === 1 ? "" : "s"}${info}`,
    `  ${status.transport} · ${MCP_SOURCE_LABELS[status.source.kind]}`,
    `  ${status.source.path}`,
    ...(status.detail ? status.detail.split("\n").map((line) => `  ${line}`) : []),
  ].join("\n");
}

export function formatStatuses(statuses: readonly McpServerStatus[]): string {
  if (statuses.length === 0) return "No MCP servers configured.";
  return statuses.map(formatStatusLine).join("\n\n");
}

export function formatCatalog(snapshot: McpSnapshot): string {
  const lines: string[] = [];
  for (const status of serverChoices(snapshot)) {
    if (lines.length) lines.push("");
    lines.push(formatStatusLine(status));
    const tools = snapshot.tools.filter((tool) => tool.serverName === status.name);
    for (const tool of tools) lines.push(formatToolLine(tool));
  }
  if (snapshot.shadowed.length > 0) {
    lines.push("");
    lines.push("Shadowed servers:");
    for (const entry of snapshot.shadowed) {
      lines.push(`  ${entry.name} in ${entry.source.path} (shadowed by ${entry.shadowedBy.path})`);
    }
  }
  if (snapshot.invalid.length > 0) {
    lines.push("");
    lines.push("Invalid servers:");
    for (const entry of snapshot.invalid) {
      lines.push(`  ${entry.name} in ${entry.source.path}: ${entry.errors.join("; ")}`);
    }
  }
  return lines.length > 0 ? lines.join("\n") : "No MCP servers configured.";
}

export function formatDiscoverySummary(result: McpDiscoveryResult): string {
  const lines: string[] = [];
  lines.push(`Sources read: ${result.sources.length}`);
  for (const source of result.sources) {
    lines.push(`  [${source.kind}] ${source.path}`);
  }
  lines.push(`Servers: ${result.servers.length}`);
  for (const server of result.servers) {
    const flag = server.disabled ? " (disabled)" : "";
    lines.push(`  ${server.name}${flag} [${server.config.transport}] from ${server.source.kind}`);
  }
  if (result.shadowed.length > 0) {
    lines.push(`Shadowed: ${result.shadowed.length}`);
    for (const entry of result.shadowed) {
      lines.push(`  ${entry.name} (${entry.source.kind}) < ${entry.shadowedBy.kind}`);
    }
  }
  if (result.invalid.length > 0) {
    lines.push(`Invalid: ${result.invalid.length}`);
    for (const entry of result.invalid) {
      lines.push(`  ${entry.name}: ${entry.errors.join("; ")}`);
    }
  }
  for (const warning of result.warnings) lines.push(`Warning: ${warning}`);
  return lines.join("\n");
}

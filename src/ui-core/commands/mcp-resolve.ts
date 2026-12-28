import { stripInvisibleFormat } from "../../app/commands/command-input.js";
import { BURP_DAST_SERVER, isBurpDastServer } from "../../mcp/burp-dast.js";
import { displayMcpConfigPath, projectMcpConfigPath, userMcpConfigPath } from "../../mcp/config-file.js";
import { serverChoices } from "../../mcp/format.js";
import { KNOWN_MCP_SERVERS, knownMcpServer } from "../../mcp/known-servers.js";
import type { McpConfigSource, McpInvalidServer, McpServerStatus } from "../../mcp/types.js";
import type { AppServices } from "../bootstrap/composition-root.js";

export type SetupServer = McpServerStatus | McpInvalidServer;

export type McpServerMatch =
  | { readonly kind: "empty" }
  | { readonly kind: "found"; readonly server: SetupServer }
  | { readonly kind: "ambiguous"; readonly matches: readonly SetupServer[] }
  | { readonly kind: "missing"; readonly query: string };

const BURP_DAST_ALIASES = new Set([BURP_DAST_SERVER, "burp suite dast", "burp-suite-dast", "burp dast"]);

export function isManagedSource(services: AppServices, source: McpConfigSource): boolean {
  const { workspaceFolder, homeDir } = services.mcp.inputs;
  return source.path === userMcpConfigPath(homeDir) || source.path === projectMcpConfigPath(workspaceFolder);
}

export function normalizeMcpQuery(raw: string): string {
  let text = stripInvisibleFormat(raw).trim();
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    text = text.slice(1, -1).trim();
  }
  return text.replace(/^@mcp:/i, "").trim();
}

export function isBurpDastAlias(raw: string): boolean {
  const normalized = normalizeMcpQuery(raw).toLowerCase();
  return isBurpDastServer(normalized) || BURP_DAST_ALIASES.has(normalized);
}

function exactCatalogId(query: string): string | undefined {
  const needle = query.toLowerCase();
  if (isBurpDastAlias(query)) return BURP_DAST_SERVER;
  return KNOWN_MCP_SERVERS.find((server) => server.id === needle || server.title.toLowerCase() === needle)?.id;
}

function resultFor(matches: readonly SetupServer[]): McpServerMatch | undefined {
  if (matches.length === 1) return { kind: "found", server: matches[0]! };
  if (matches.length > 1) return { kind: "ambiguous", matches };
  return undefined;
}

export function allMcpServers(
  services: AppServices,
  options: { readonly includeSession?: boolean; readonly includeInvalid?: boolean } = {},
): SetupServer[] {
  const { snapshot } = services.mcp.getState();
  const active = serverChoices(snapshot).filter(({ source }) => options.includeSession !== false || source.kind !== "clai-session");
  return options.includeInvalid === false ? [...active] : [...active, ...snapshot.invalid];
}

export function matchMcpServer(
  services: AppServices,
  raw: string,
  options: { readonly includeSession?: boolean; readonly includeInvalid?: boolean } = {},
): McpServerMatch {
  const query = normalizeMcpQuery(raw);
  if (!query) return { kind: "empty" };
  const needle = query.toLowerCase();
  const { snapshot } = services.mcp.getState();
  const active = serverChoices(snapshot).filter(({ source }) => options.includeSession !== false || source.kind !== "clai-session");
  const pool: SetupServer[] = options.includeInvalid === false ? active : [...active, ...snapshot.invalid];

  const exact = resultFor(pool.filter((entry) => entry.name.toLowerCase() === needle));
  if (exact) return exact;

  const catalogId = exactCatalogId(query);
  if (catalogId) {
    const byCatalog = resultFor(pool.filter((entry) => entry.name.toLowerCase() === catalogId));
    if (byCatalog) return byCatalog;
  }

  const alias = snapshot.shadowed.find((entry) => entry.name.toLowerCase() === needle);
  if (alias) {
    const winner = active.find((status) => status.name === alias.shadowedByName);
    if (winner) return { kind: "found", server: winner };
  }

  const partialId = knownMcpServer(query)?.id;
  const partials = [...new Set(pool.filter((entry) => {
    const lower = entry.name.toLowerCase();
    return lower.includes(needle) || (partialId !== undefined && lower === partialId);
  }))];
  return resultFor(partials) ?? { kind: "missing", query };
}

export function formatAmbiguousMatches(services: AppServices, query: string, matches: readonly SetupServer[]): string {
  const items = matches.map((entry) => {
    const place = displayMcpConfigPath(entry.source.path, services.mcp.inputs.workspaceFolder);
    const state = "errors" in entry ? "needs setup" : entry.status;
    return `${place} (${state})`;
  });
  return `multiple MCP servers match "${query}": ${items.join(", ")} · use /mcp setup to pick one`;
}

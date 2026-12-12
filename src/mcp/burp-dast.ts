import { computeConfigSignature } from "./discovery.js";
import type { McpHttpConfig, McpServerConfig, McpServerDefinition, McpToolDescriptor } from "./types.js";

export const BURP_DAST_SERVER = "burp-dast";
export const BURP_DAST_API_KEY = "DAST_API_KEY";
export const BURP_DAST_ENDPOINT_HINT = "Enter an HTTPS Burp Suite DAST dashboard URL or its exact /mcp/v1 endpoint, without credentials, a query, or a fragment.";

const MCP_PATH = "/mcp/v1";
const REPORTING_TOOLS = new Set([
  "list_folders",
  "list_sites",
  "list_scans",
  "get_scan",
  "get_scan_status",
  "get_scan_summary",
  "list_issues",
  "list_issue_records",
  "list_scan_issues",
  "list_site_issues",
]);

export function isBurpDastServer(name: string): boolean {
  return name.toLowerCase() === BURP_DAST_SERVER;
}

export function burpDastEndpoint(input: string): string | undefined {
  const url = input.trim();
  const match = /^https:\/\/[^/?#@\\\s]+(\/.*)?$/i.exec(url);
  if (!match || !URL.canParse(url)) return undefined;
  const path = match[1] ?? "/";
  if (path !== "/" && path !== MCP_PATH) return undefined;
  return `${new URL(url).origin}${MCP_PATH}`;
}

export function burpDastKey(input: string | undefined): string | undefined {
  const key = input?.trim() ?? "";
  return key.length <= 4096 && /^[A-Za-z0-9._~+/-]+=*$/.test(key) ? key : undefined;
}

export function burpDastBearerToken(config: McpHttpConfig): string | undefined {
  const headers = Object.entries(config.headers).filter(([key]) => key.toLowerCase() === "authorization");
  if (headers.length > 1) return undefined;
  if (config.auth?.kind === "bearer") return headers.length === 0 ? config.auth.token : undefined;
  if (config.auth && config.auth.kind !== "none") return undefined;
  return /^Bearer (.+)$/i.exec(headers[0]?.[1] ?? "")?.[1];
}

export function burpDastConnectionIssue(config: McpServerConfig): string | undefined {
  if (config.transport !== "http") return "Burp Suite DAST requires Streamable HTTP.";
  if (!burpDastEndpoint(config.url) || !config.url.endsWith(MCP_PATH)) return BURP_DAST_ENDPOINT_HINT;
  const token = burpDastBearerToken(config);
  if (!token || burpDastKey(token) !== token) return "Burp Suite DAST requires a valid API key as a Bearer credential.";
  return undefined;
}

export function isBurpDastReportingTool(tool: McpToolDescriptor, secrets: readonly string[]): boolean {
  if (tool.annotations?.readOnlyHint !== true || tool.annotations.destructiveHint === true) return false;
  const name = tool.name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replaceAll("-", "_").toLowerCase();
  if (!REPORTING_TOOLS.has(name.replace(/^burp_dast_/, ""))) return false;
  const descriptor = JSON.stringify(tool);
  return !secrets.some((secret) => secret.length > 0 && descriptor.includes(secret));
}

function bearerConfig(url: string, token: string): McpHttpConfig {
  return { transport: "http", url, headers: {}, auth: { kind: "bearer", token } };
}

export function burpDastEnvironmentSnippet(url: string): string {
  return JSON.stringify({ [BURP_DAST_SERVER]: bearerConfig(url, `\${env:${BURP_DAST_API_KEY}}`) });
}

export function burpDastSessionDefinition(url: string, token: string): McpServerDefinition {
  const config = bearerConfig(url, token);
  return {
    name: BURP_DAST_SERVER,
    config,
    disabled: false,
    toolSelection: "all",
    source: { kind: "clai-session", path: url, rank: 0 },
    signature: computeConfigSignature(config),
    secretValues: [token],
  };
}

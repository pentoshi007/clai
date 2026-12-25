import {
  BURP_DAST_API_KEY,
  BURP_DAST_ENDPOINT_HINT,
  BURP_DAST_SERVER,
  burpDastEndpoint,
  burpDastEnvironmentSnippet,
  burpDastKey,
  burpDastSessionDefinition,
  isBurpDastServer,
} from "../../mcp/burp-dast.js";
import { userMcpConfigPath, writeUserMcpServer } from "../../mcp/config-file.js";
import { formatMcpToken } from "../../mcp/mentions.js";
import type { McpRuntimeState } from "../../mcp/runtime.js";
import type { McpServerStatus, McpSnapshot } from "../../mcp/types.js";
import type { AppServices } from "../bootstrap/composition-root.js";
import { ensureUsableMcpConfig } from "./mcp-config-repair.js";

const TITLE = "Burp Suite DAST";

type DastCredential = { kind: "environment" } | { kind: "session"; key: string };

function configurationConflict(snapshot: McpSnapshot, path: string, usingEnvironment: boolean): string | undefined {
  const existing = [...snapshot.statuses, ...snapshot.invalid, ...snapshot.shadowed].find(
    (entry) => isBurpDastServer(entry.name) && entry.source.kind !== "clai-session",
  );
  if (!existing) return undefined;
  if (existing.name === BURP_DAST_SERVER && existing.source.path === path) {
    if (usingEnvironment) return undefined;
    return `A saved Burp Suite DAST entry already exists in ${path}. Set ${BURP_DAST_API_KEY} before launching clai, or remove the entry to use a session-only key.`;
  }
  return `Burp Suite DAST is configured in ${existing.source.path}. Manage it there or use /mcp reconnect ${existing.name}.`;
}

async function requestEndpoint(services: AppServices, usingEnvironment: boolean): Promise<string | undefined> {
  const input = await services.overlay.openTextEditor({
    title: `Set up ${TITLE}`,
    prompt: `${BURP_DAST_ENDPOINT_HINT} ${usingEnvironment
      ? `Only the endpoint and a ${BURP_DAST_API_KEY} reference are saved.`
      : "Enter the API key in the next, masked prompt; this connection is session only."}`,
    placeholder: "https://dast.example.com",
    submitLabel: usingEnvironment ? "save and connect" : "continue",
  });
  if (input === undefined) return undefined;
  const endpoint = burpDastEndpoint(input);
  if (!endpoint) services.session.notice("warn", BURP_DAST_ENDPOINT_HINT);
  return endpoint;
}

async function requestSessionKey(services: AppServices, endpoint: string): Promise<string | undefined> {
  const input = await services.overlay.openSecret({
    title: `${TITLE} API key`,
    prompt: `Enter an API key with read permissions for ${endpoint}. It is not saved.`,
  });
  if (input === undefined) return undefined;
  const key = burpDastKey(input);
  if (!key) services.session.notice("warn", "Enter the API key only, without a Bearer prefix or whitespace inside it.");
  return key;
}

async function connectSavedDast(services: AppServices, endpoint: string): Promise<McpRuntimeState> {
  const written = await writeUserMcpServer(burpDastEnvironmentSnippet(endpoint), { homeDir: process.env.CLAI_MCP_HOME });
  if (!written.ok) throw new Error(`MCP config not changed · ${written.displayPath} · ${written.error}`);
  const state = await services.mcp.refresh();
  return state.snapshot.statuses.some((server) => server.name === BURP_DAST_SERVER && server.status === "stopped")
    ? services.mcp.reconnect(BURP_DAST_SERVER)
    : state;
}

async function connectDast(
  services: AppServices,
  endpoint: string,
  credential: DastCredential,
): Promise<McpServerStatus | undefined> {
  const toast = services.toast.show(`connecting ${TITLE}…`, { level: "info", sticky: true });
  try {
    const state = credential.kind === "environment"
      ? await connectSavedDast(services, endpoint)
      : await services.mcp.registerSessionServer(burpDastSessionDefinition(endpoint, credential.key));
    const status = state.snapshot.statuses.find((server) => server.name === BURP_DAST_SERVER);
    if (status?.status !== "ready") {
      services.session.notice("warn", `${TITLE} not ready · ${status?.detail ?? state.error ?? status?.status ?? "not discovered"} · see /mcp status`);
      return undefined;
    }
    const scope = credential.kind === "environment" ? "user config" : "session only";
    services.session.notice("info", `${TITLE} connected (${scope}) · ${status.toolCount} read-only tools · use ${formatMcpToken(status.name)}`);
    return status;
  } catch (error) {
    services.session.notice("warn", `${TITLE} could not connect · ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  } finally {
    services.toast.dismiss(toast);
  }
}

export async function setupBurpDast(services: AppServices): Promise<McpServerStatus | undefined> {
  const envKey = process.env[BURP_DAST_API_KEY];
  if (envKey && burpDastKey(envKey) !== envKey) {
    services.session.notice("warn", `Invalid ${BURP_DAST_API_KEY} in the startup environment. Set it to the raw API key, or unset it to enter a session-only key.`);
    return undefined;
  }
  const { snapshot } = await services.mcp.ensureReady();
  const path = userMcpConfigPath(process.env.CLAI_MCP_HOME);
  if (envKey && !await ensureUsableMcpConfig(services, path)) return undefined;
  const conflict = configurationConflict(snapshot, path, Boolean(envKey));
  if (conflict) {
    services.session.notice("warn", conflict);
    return undefined;
  }
  const endpoint = await requestEndpoint(services, Boolean(envKey));
  if (!endpoint) return undefined;
  if (envKey) return connectDast(services, endpoint, { kind: "environment" });
  const key = await requestSessionKey(services, endpoint);
  return key ? connectDast(services, endpoint, { kind: "session", key }) : undefined;
}

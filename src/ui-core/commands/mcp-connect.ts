import { formatMcpToken } from "../../mcp/mentions.js";
import type { McpServerStatus } from "../../mcp/types.js";
import type { AppServices } from "../bootstrap/composition-root.js";
import { composerActionPort } from "../composer/composer-action-port.js";
import { changeAuthentication } from "./mcp-reconfigure.js";
import { needsBuiltinSetup, setupMcp, type SetupServer } from "./mcp-setup.js";

const DEVICE_PAGER_TITLE = "MCP sign-in · ";

export function countLabel(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export function reportMcpError(services: AppServices, error: unknown): void {
  services.session.notice("warn", `MCP · ${error instanceof Error ? error.message : "setup failed"}`);
}

export function serverStatus(services: AppServices, name: string): McpServerStatus | undefined {
  return services.mcp.getState().snapshot.statuses.find((candidate) => candidate.name === name);
}

export function canSignIn(services: AppServices, status: McpServerStatus): boolean {
  return services.mcp.canLogin(status.name) && services.mcp.needsSignIn(status.name);
}

export function zapWarning(status: McpServerStatus): string | undefined {
  if (status.source.kind !== "clai-builtin" || status.name !== "zap") return;
  if (status.status === "error" || status.status === "degraded") return status.detail;
}

export function selectServer(services: AppServices, status: McpServerStatus, announce = true): void {
  if (status.status !== "ready") {
    const action = status.status === "stopped" ? "start" : "reconnect";
    const detail = status.detail ? ` · ${status.detail}` : "";
    services.session.notice("warn", zapWarning(status) ?? `MCP server ${status.name} is ${status.status}${detail} · use /mcp ${action} ${status.name}`);
    return;
  }
  const token = formatMcpToken(status.name);
  if (composerActionPort.insert(`${token} `)) {
    services.focus.focusRegion("composer");
    return;
  }
  services.mcp.selectServer(status.name);
  if (!announce) return;
  services.session.notice("info", `type ${token} in your prompt to use this server · ${countLabel(status.toolCount, "live tool")}`);
}

export async function configureServer(services: AppServices, server: SetupServer): Promise<void> {
  const status = await setupMcp(services, server);
  if (status) selectServer(services, status);
}

export async function activateServer(services: AppServices, status: McpServerStatus): Promise<void> {
  if (status.status === "ready") return selectServer(services, status);
  if (status.source.kind === "clai-builtin" && (status.status === "error" || await needsBuiltinSetup(services, status))) {
    return configureServer(services, status);
  }
  if (status.status !== "available") return selectServer(services, status);
  services.session.notice("info", `starting ${status.name} MCP · ${status.detail}`);
  const state = await services.mcp.startAvailable([status.name]);
  const next = state.snapshot.statuses.find((entry) => entry.name === status.name);
  if (next) return selectServer(services, next);
  services.session.notice("warn", state.error ?? `MCP server ${status.name} is no longer available.`);
}

function closeDevicePager(services: AppServices): void {
  const overlay = services.overlay.getState();
  if (overlay.kind === "pager" && overlay.title.startsWith(DEVICE_PAGER_TITLE)) services.overlay.close();
}

export async function signInServer(services: AppServices, status: McpServerStatus): Promise<void> {
  if (!services.mcp.canLogin(status.name)) {
    services.session.notice("warn", `MCP server ${status.name} is not configured for OAuth login`);
    return;
  }
  services.session.notice("info", `starting sign-in for MCP server ${status.name}…`);
  const result = await services.mcp.agentLogin(status.name);
  closeDevicePager(services);
  if (!result.ok && result.signInNeed) {
    const reason = result.signInNeed === "client"
      ? "does not register apps automatically · enter an OAuth client from its developer console"
      : "has no browser sign-in · choose how to authenticate";
    services.session.notice("info", `${status.name} ${reason}`);
    return completeSetup(services, await changeAuthentication(services, status, result.signInNeed), true);
  }
  if (!result.ok && !result.signInNeed && status.source.kind !== "clai-builtin" && status.source.kind !== "clai-session" && !result.output.includes("/mcp")) {
    services.session.notice("warn", `${result.output} · use /mcp setup ${status.name} to update credentials or /mcp remove ${status.name}`);
    return;
  }
  services.session.notice(result.ok ? "info" : "warn", result.output);
  const next = result.ok ? serverStatus(services, status.name) : undefined;
  if (next?.status === "ready") selectServer(services, next);
}

export async function completeSetup(
  services: AppServices,
  status: McpServerStatus | undefined,
  login = false,
): Promise<void> {
  if (!status) return;
  if (services.mcp.needsSignIn(status.name)) return signInServer(services, status);
  if (status.status === "ready") return selectServer(services, status, false);
  if (login && services.mcp.canLogin(status.name)) return signInServer(services, status);
  if (status.authRequired) {
    services.session.notice("warn", `${status.name} rejected these credentials · choose how to sign in`);
    return completeSetup(services, await changeAuthentication(services, status), true);
  }
}

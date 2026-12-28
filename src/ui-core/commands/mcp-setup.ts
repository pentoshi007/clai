import { browserPath } from "../../mcp/builtins/browser.js";
import { caidoToken, hasCaidoLogin, localOrigin, zapKey } from "../../mcp/builtins/servers.js";
import { DEFAULT_ZAP_URL, zapHttpOrigin } from "../../mcp/builtins/zap.js";
import { isBurpDastServer } from "../../mcp/burp-dast.js";
import { serverChoices } from "../../mcp/format.js";
import type { McpInputValues } from "../../mcp/input-vault.js";
import type { McpServerStatus } from "../../mcp/types.js";
import type { AppServices } from "../bootstrap/composition-root.js";
import { setupBurpDast } from "./burp-dast-setup.js";
import { chooseMcpOption, configureMcpFields, publicMcpField } from "./mcp-inputs.js";

import { formatAmbiguousMatches, isManagedSource, matchMcpServer, type SetupServer } from "./mcp-resolve.js";
export type { SetupServer };

export function setupServers(services: AppServices): SetupServer[] {
  const { snapshot } = services.mcp.getState();
  const eligible = serverChoices(snapshot).filter(({ source }) => source.kind !== "clai-session");
  return [...eligible, ...snapshot.invalid];
}

export function findSetupServer(services: AppServices, name: string): SetupServer | undefined {
  const match = matchMcpServer(services, name, { includeSession: false });
  return match.kind === "found" ? match.server : undefined;
}

function builtinSettings(services: AppServices, name: string) {
  const { env, vault } = services.mcp.inputs;
  return { ...env, ...vault.get(`builtin:${name}`) };
}

export async function needsBuiltinSetup(services: AppServices, status: McpServerStatus): Promise<boolean> {
  if (status.source.kind !== "clai-builtin") return false;
  const settings = builtinSettings(services, status.name);
  if (status.name === "zap") return ![settings.ZAP_MCP_KEY, settings.ZAP_MCP_SECURITY_KEY].some((key) => key?.trim());
  if (status.name !== "caido") return false;
  const hasToken = [settings.CAIDO_ACCESS_TOKEN, settings.CAIDO_PAT].some((key) => key?.trim());
  return !hasToken && !await hasCaidoLogin();
}

function defaultOrigin(key: string, configured: string | undefined, fallback: string): string {
  try {
    return localOrigin(key, configured?.trim() || fallback);
  } catch {
    return fallback;
  }
}

async function zapSettings(services: AppServices): Promise<McpInputValues | undefined> {
  const { ZAP_MCP_URL } = builtinSettings(services, "zap");
  const current = defaultOrigin("ZAP_MCP_URL", ZAP_MCP_URL, DEFAULT_ZAP_URL);
  const http = zapHttpOrigin(new URL(current));
  const origin = await publicMcpField(services, "ZAP · server URL",
    `Use the port in Options → MCP Integration, without /mcp.\nHTTPS needs ZAP's CA. If Secure Only is off, ${http} also works.`,
    current);
  if (!origin) return;
  const url = localOrigin("ZAP_MCP_URL", origin);
  const key = await services.overlay.openSecret({
    title: "ZAP · MCP security key",
    prompt: `Paste the Security Key from Options → MCP Integration for ${url}. No Bearer prefix or API key. Saved encrypted locally.`,
  });
  if (!key) return;
  return { ZAP_MCP_URL: url, ZAP_MCP_KEY: zapKey(key) };
}

async function caidoSettings(services: AppServices): Promise<McpInputValues | undefined> {
  const { CAIDO_URL } = builtinSettings(services, "caido");
  const origin = await publicMcpField(services, "Caido · local URL", "Start Caido. Enter its local HTTP(S) origin, including the port.",
    defaultOrigin("CAIDO_URL", CAIDO_URL, "http://127.0.0.1:8080"));
  if (!origin) return;
  const url = localOrigin("CAIDO_URL", origin);
  if (await hasCaidoLogin()) {
    const method = await chooseMcpOption(services, `Connect to ${url}`, ["Local token", "Saved Caido MCP login"]);
    if (!method) return;
    if (method === "Saved Caido MCP login") return { CAIDO_URL: url, CAIDO_ACCESS_TOKEN: "", CAIDO_PAT: "" };
  }
  const input = await services.overlay.openSecret({
    title: "Caido · access token",
    prompt: `Enter a local instance token for ${url}, not a Caido Cloud token. Saved encrypted locally.`,
  });
  return input ? { CAIDO_URL: url, CAIDO_ACCESS_TOKEN: caidoToken(input) } : undefined;
}

async function browserSettings(services: AppServices, name: string): Promise<McpInputValues | undefined> {
  if (name !== "chrome" && name !== "firefox") throw new Error(`No built-in setup for ${name}.`);
  const variable = name === "chrome" ? "CLAI_CHROME_PATH" : "CLAI_FIREFOX_PATH";
  const browser = name === "chrome" ? "Chrome or Chromium" : "Firefox 153+";
  const path = await publicMcpField(services, `${name} · browser executable`,
    `Enter an absolute path to the ${browser} executable, not a directory or .app bundle. Uses an isolated headless profile.`,
    builtinSettings(services, name)[variable]);
  if (!path) return;
  return { [variable]: await browserPath(name, { [variable]: path }) };
}

async function configureBuiltin(services: AppServices, name: string): Promise<boolean> {
  let values: McpInputValues | undefined;
  if (name === "zap") values = await zapSettings(services);
  else if (name === "caido") values = await caidoSettings(services);
  else values = await browserSettings(services, name);
  if (!values) return false;
  await services.mcp.inputs.vault.save(`builtin:${name}`, values);
  return true;
}

async function configure(services: AppServices, server: SetupServer): Promise<boolean> {
  const { name, source } = server;
  if (source.kind === "clai-builtin") return configureBuiltin(services, name);
  const target = services.mcp.inputs.find(name, source.path);
  if (!target) throw new Error(`Run /mcp refresh before configuring ${name}.`);
  return configureMcpFields(services, target);
}

export async function refreshMcpServer(services: AppServices, name: string): Promise<McpServerStatus | undefined> {
  const { mcp } = services;
  const before = await mcp.ensureReady();
  const previous = before.snapshot.statuses.find((entry) => entry.name === name);
  const state = await mcp.refresh();
  if (state.error) throw new Error(state.error);
  const status = serverChoices(state.snapshot).find((entry) => entry.name === name);
  if (!status) return;
  const retainedFailure = status.source.kind === "clai-builtin" && status.status === "error" && status.signature === previous?.signature;
  if (status.status !== "available" && status.status !== "stopped" && !retainedFailure) return status;
  const connected = await mcp.reconnect(name);
  return connected.snapshot.statuses.find((entry) => entry.name === name);
}

export async function setupMcp(services: AppServices, server: SetupServer): Promise<McpServerStatus | undefined> {
  if (isBurpDastServer(server.name)) return setupBurpDast(services);
  if (!await configure(services, server)) return;
  const toast = services.toast.show(`connecting ${server.name}…`, { level: "info", sticky: true });
  try {
    const status = await refreshMcpServer(services, server.name);
    if (!status || status.source.path !== server.source.path) throw new Error("Server configuration changed. Check /mcp status.");
    return status;
  } finally {
    services.toast.dismiss(toast);
  }
}

export async function clearServerInputs(services: AppServices, server: SetupServer): Promise<void> {
  if (server.source.kind === "clai-session") {
    services.session.notice("info", `Session-only server ${server.name} has no saved inputs · use /mcp stop ${server.name} to disconnect it`);
    return;
  }
  const { inputs } = services.mcp;
  const id = server.source.kind === "clai-builtin" ? `builtin:${server.name}` : inputs.find(server.name, server.source.path)?.id;
  const hadInputs = Boolean(id && Object.keys(inputs.vault.get(id)).length);
  const canSignOut = !("errors" in server) && services.mcp.canLogin(server.name);
  const managed = isManagedSource(services, server.source);
  const nextStep = managed
    ? `use /mcp setup ${server.name} to re-enter values or /mcp remove ${server.name} to delete it`
    : "environment and source configuration unchanged";
  if (!hadInputs && !canSignOut) {
    services.session.notice("info", `No saved MCP inputs for ${server.name} · ${managed ? `use /mcp remove ${server.name} to delete its configuration` : "environment and source configuration unchanged"}`);
    return;
  }
  if (hadInputs && id) await inputs.vault.save(id, {});
  if (canSignOut) await services.mcp.signOut(server.name, { reconnect: false });
  const active = !("errors" in server) && server.status !== "available" && server.status !== "stopped" && server.status !== "disabled";
  if (active) await services.mcp.stopServer(server.name);
  await services.mcp.refresh();
  const message = hadInputs && canSignOut
    ? `Cleared saved inputs and sign-in for ${server.name} · ${nextStep}`
    : hadInputs
      ? `Cleared saved inputs for ${server.name} · ${nextStep}`
      : `Cleared any saved sign-in for ${server.name}; no saved key inputs were present · ${managed ? `use /mcp remove ${server.name} to delete its configuration` : "environment and source configuration unchanged"}`;
  services.session.notice("info", message);
}

export async function clearMcpInputs(services: AppServices, name: string): Promise<void> {
  const match = matchMcpServer(services, name, { includeSession: true });
  if (match.kind === "empty") {
    services.session.notice("warn", "usage: /mcp clear <server>");
    return;
  }
  if (match.kind === "ambiguous") {
    services.session.notice("warn", formatAmbiguousMatches(services, name.trim(), match.matches));
    return;
  }
  if (match.kind === "missing") {
    services.session.notice("warn", `no MCP server matching "${match.query}" · use /mcp status or /mcp list`);
    return;
  }
  await clearServerInputs(services, match.server);
}

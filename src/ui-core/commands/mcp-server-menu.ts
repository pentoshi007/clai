import { displayMcpConfigPath } from "../../mcp/config-file.js";
import { formatStatusLine } from "../../mcp/format.js";
import { knownMcpServer } from "../../mcp/known-servers.js";
import type { McpServerStatus } from "../../mcp/types.js";
import type { AppServices } from "../bootstrap/composition-root.js";
import type { PickerOption } from "../rendering/picker-filter.js";
import { SHORT_DESCRIPTION_LINES } from "../rendering/picker-layout.js";
import {
  activateServer, canSignIn, completeSetup, configureServer, countLabel, reportMcpError, selectServer, serverStatus, signInServer,
} from "./mcp-connect.js";
import { chooseMcpOption } from "./mcp-inputs.js";
import { changeAccess, changeAuthentication, removeServer } from "./mcp-reconfigure.js";
import { isManagedSource } from "./mcp-resolve.js";
import { clearServerInputs, findSetupServer, type SetupServer } from "./mcp-setup.js";
import { openToolBrowser } from "./mcp-tools-view.js";

interface ServerAction extends PickerOption {
  readonly keepOpen?: boolean;
  readonly run: () => void | Promise<void>;
}

const RUNNING = new Set<McpServerStatus["status"]>(["ready", "degraded", "connecting", "error"]);

async function reconnectServer(services: AppServices, status: McpServerStatus): Promise<void> {
  services.session.notice("info", `connecting MCP server ${status.name}…`);
  const { snapshot } = await services.mcp.reconnect(status.name);
  const next = snapshot.statuses.find(({ name }) => name === status.name);
  if (next?.status !== "ready" || services.mcp.needsSignIn(status.name)) return completeSetup(services, next ?? status);
  services.session.notice("info", `MCP server ${next.name} live · ${countLabel(next.toolCount, "tool")}`);
}

function sessionActions(services: AppServices, status: McpServerStatus): ServerAction[] {
  const group = "Use";
  const { selection } = services.mcp.getState();
  const inUse = selection.mode === "all" || (selection.mode === "servers" && selection.serverNames.includes(status.name));
  const actions: ServerAction[] = [];
  if (canSignIn(services, status)) {
    actions.push({ value: "sign-in", label: "Sign in", description: "Opens your browser, or gives you a link to use on another device",
      icon: "→", tone: "warn", group, run: () => signInServer(services, status) });
  }
  if (status.status === "ready") {
    actions.push({ value: "use", label: inUse ? "Add to your prompt again" : "Use in this chat", description: `Adds @mcp:${status.name} to your prompt`,
      icon: "●", tone: "success", group, run: () => selectServer(services, status) });
    actions.push({ value: "tools", label: `Browse ${countLabel(status.toolCount, "tool")}`, description: "What each tool does, its inputs and whether it can change data",
      icon: "○", tone: "accent", group, run: () => { openToolBrowser(services, status.name); } });
  }
  if (status.status === "available") {
    actions.push({ value: "start", label: "Start", description: status.detail, icon: "→", tone: "accent", group,
      run: () => activateServer(services, status) });
  } else if (status.status !== "ready" && status.status !== "disabled") {
    actions.push({ value: "reconnect", label: status.status === "stopped" ? "Start" : "Try again", description: "Reconnect and reload its tools",
      icon: "⟳", tone: "accent", group, run: () => reconnectServer(services, status) });
  }
  return actions;
}

function settingsActions(services: AppServices, server: SetupServer, status: McpServerStatus | undefined): ServerAction[] {
  const group = "Settings";
  if (server.source.kind === "clai-session") return [];
  if (server.source.kind === "clai-builtin") {
    return [{ value: "setup", label: "Change settings", description: "Address, credentials or program path",
      icon: "→", tone: "accent", group, run: () => configureServer(services, server) }];
  }
  const actions: ServerAction[] = [];
  const { name } = server;
  const target = services.mcp.inputs.find(name, server.source.path);
  const remote = status !== undefined && status.transport !== "stdio";
  if (target?.fields.length || !remote) {
    actions.push({ value: "setup", label: target?.fields.length ? "Enter keys and values" : "Set environment variables",
      description: "Saved encrypted on this machine, not in the config file", icon: "→", tone: "accent", group,
      run: () => configureServer(services, server) });
  }
  if (remote) {
    const copied = isManagedSource(services, server.source) ? "" : ". Saves a copy to this project; the original file stays unchanged";
    actions.push({ value: "auth", label: "Change how it signs in", description: `Token, custom header, browser sign-in or your own OAuth client${copied}`,
      icon: "→", tone: "accent", group, run: async () => completeSetup(services, await changeAuthentication(services, server), true) });
  }
  const known = knownMcpServer(name);
  if (known?.id === name && known.accessLevels) {
    actions.push({ value: "access", label: "Change permissions", description: known.accessLevels.map(({ label }) => label).join(" / "),
      icon: "→", tone: "accent", group, run: async () => completeSetup(services, await changeAccess(services, server, known), true) });
  }
  return actions;
}

export async function confirmRemoval(services: AppServices, server: SetupServer): Promise<void> {
  const place = displayMcpConfigPath(server.source.path, services.mcp.inputs.workspaceFolder);
  const choice = await chooseMcpOption(services, `Remove ${server.name}?`, [
    { label: "Remove", description: `Deletes it from ${place} with its saved keys and sign-in on this machine` },
    { label: "Keep", description: "Change nothing" },
  ]);
  if (choice !== "Remove") return;
  await removeServer(services, server);
  services.session.notice("info", `removed MCP server ${server.name}`);
}

function maintenanceActions(services: AppServices, server: SetupServer, status: McpServerStatus | undefined): ServerAction[] {
  const group = "Manage";
  const { name } = server;
  const actions: ServerAction[] = [{
    value: "details", label: "Details", description: "Status, source file and full messages", icon: "○", tone: "muted", group, keepOpen: true,
    run: () => { services.overlay.openPager(`MCP · ${name}`, serverDetails(server), undefined, undefined, "plain"); },
  }];
  if (status && RUNNING.has(status.status)) {
    actions.push({ value: "stop", label: "Stop for this session", description: "Disconnects and hides its tools until you start it again",
      icon: "■", tone: "muted", group, run: async () => {
        await services.mcp.stopServer(name);
        services.session.notice("info", `stopped MCP server ${name}`);
      } });
  }
  if (services.mcp.signedIn(name)) {
    actions.push({ value: "sign-out", label: "Sign out", description: "Forgets the sign-in on this machine. Revoke access in the service's own settings.",
      icon: "■", tone: "muted", group, run: async () => {
        await services.mcp.signOut(name);
        services.session.notice("info", `signed out of ${name}`);
      } });
  }
  const { inputs } = services.mcp;
  const saved = server.source.kind === "clai-builtin" ? `builtin:${name}` : inputs.find(name, server.source.path)?.id;
  if (saved && Object.keys(inputs.vault.get(saved)).length) {
    actions.push({ value: "clear", label: "Forget saved keys", description: "Deletes saved values and stops the server",
      icon: "✗", tone: "error", group, run: () => clearServerInputs(services, server) });
  }
  if (isManagedSource(services, server.source)) {
    actions.push({ value: "remove", label: "Remove server", description: "Deletes its definition, saved keys and sign-in",
      icon: "✗", tone: "error", group, run: () => confirmRemoval(services, server) });
  }
  return actions;
}

function serverDetails(server: SetupServer): string {
  if ("errors" in server) {
    return [`${server.name} · needs attention`, "", ...server.errors.map((error) => `- ${error}`), "", `Defined in ${server.source.path}`].join("\n");
  }
  return formatStatusLine(server);
}

export function openServerMenu(services: AppServices, target: string | SetupServer): boolean {
  const server: SetupServer | undefined = typeof target === "string"
    ? findSetupServer(services, target) ?? serverStatus(services, target)
    : target;
  if (!server) return false;
  const status = "errors" in server ? undefined : server;
  const actions = [
    ...(status ? sessionActions(services, status) : []),
    ...settingsActions(services, server, status),
    ...maintenanceActions(services, server, status),
  ];
  const state = status ? status.status : "needs attention";
  return services.overlay.openPicker({
    title: `${server.name} · ${state}`, twoLine: true, searchDescription: true, descriptionLines: SHORT_DESCRIPTION_LINES,
    options: actions.map(({ run: _run, keepOpen: _keepOpen, ...option }) => option),
  }, (value) => {
    const action = actions.find((candidate) => candidate.value === value);
    if (!action) return;
    if (!action.keepOpen) services.overlay.close();
    void Promise.resolve().then(action.run).catch((error: unknown) => reportMcpError(services, error));
  });
}

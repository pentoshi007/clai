import type { CommandInvocation } from "../../app/commands/command.js";
import { isBurpDastServer } from "../../mcp/burp-dast.js";
import { displayMcpConfigPath, projectMcpConfigPath } from "../../mcp/config-file.js";
import { formatCatalog, formatStatuses, formatToolLine, serverChoices } from "../../mcp/format.js";
import { KNOWN_MCP_SERVERS, knownMcpServer } from "../../mcp/known-servers.js";
import { looksLikePastedServer } from "../../mcp/pasted-server.js";
import { mcpSelectionLabel } from "../../mcp/runtime.js";
import type { McpServerStatus } from "../../mcp/types.js";
import type { AppServices } from "../bootstrap/composition-root.js";
import { SHORT_DESCRIPTION_LINES } from "../rendering/picker-layout.js";
import { setupBurpDast } from "./burp-dast-setup.js";
import { addPastedServer, guidedMcpServer, installKnownServer } from "./mcp-add.js";
import { repairMcpConfigFile } from "./mcp-config-repair.js";
import {
  activateServer, completeSetup, configureServer, countLabel, reportMcpError, selectServer, signInServer, zapWarning,
} from "./mcp-connect.js";
import {
  ADD_VALUE, ALL_VALUE, BURP_DAST_VALUE, FIX_PREFIX, GUIDED_VALUE, KNOWN_PREFIX, LOGIN_PREFIX, OFF_VALUE, REPAIR_PREFIX, SETUP_VALUE,
  mcpPickerOptions, mcpPickerTitle, pickerServerName,
} from "./mcp-picker.js";
import { openServerMenu } from "./mcp-server-menu.js";
import { clearMcpInputs, findSetupServer, needsBuiltinSetup, setupServers } from "./mcp-setup.js";
import { openToolBrowser } from "./mcp-tools-view.js";

type McpSubcommandHandler = (services: AppServices, tail: string) => void | Promise<void>;

function selectionText(services: AppServices): string {
  return mcpSelectionLabel(services.mcp.getState().selection);
}

function resolveServer(statuses: readonly McpServerStatus[], query: string): McpServerStatus | undefined {
  const needle = query.trim().toLowerCase();
  const exact = statuses.find((status) => status.name.toLowerCase() === needle);
  if (exact) return exact;
  const partial = statuses.filter((status) => status.name.toLowerCase().includes(needle));
  return partial.length === 1 ? partial[0] : undefined;
}

function resolveConfiguredServer(services: AppServices, query: string): McpServerStatus | undefined {
  const { snapshot } = services.mcp.getState();
  const direct = resolveServer(serverChoices(snapshot), query);
  if (direct) return direct;
  const needle = query.trim().toLowerCase();
  const alias = snapshot.shadowed.find((entry) => entry.name.toLowerCase() === needle);
  return alias && snapshot.statuses.find((status) => status.name === alias.shadowedByName);
}

function requireServer(services: AppServices, query: string, command: string): McpServerStatus | undefined {
  const status = resolveConfiguredServer(services, query);
  if (!status) {
    services.session.notice("warn", query ? `no unique MCP server matching "${query}"` : `usage: /mcp ${command} <server>`);
  }
  return status;
}

function locationLines(services: AppServices): string[] {
  const target = projectMcpConfigPath();
  const { snapshot } = services.mcp.getState();
  const paths = new Set<string>([
    ...snapshot.statuses
      .filter((status) => status.source.kind !== "clai-session" && status.source.kind !== "clai-builtin")
      .map((status) => status.source.path),
    ...snapshot.invalid.map((entry) => entry.source.path),
  ]);
  paths.delete(target);
  return [
    `Project config: ${displayMcpConfigPath(target)}`,
    ...[...paths].sort().map((path) => `Inherited config: ${path}`),
  ];
}

function openTextPager(services: AppServices, title: string, body: string): void {
  services.overlay.openPager(title, body, undefined, undefined, "plain");
}

async function addKnownServer(services: AppServices, query: string): Promise<void> {
  const known = knownMcpServer(query);
  if (!known) {
    const catalog = KNOWN_MCP_SERVERS.map((server) => server.id).join(", ");
    services.session.notice("warn", `unknown catalog server "${query}" · catalog: ${catalog} · or paste a JSON definition or URL`);
    return;
  }
  const existing = findSetupServer(services, known.id);
  if (existing && "errors" in existing) return configureServer(services, existing);
  if (existing) {
    if (services.mcp.needsSignIn(existing.name)) return signInServer(services, existing);
    if (existing.status === "ready") return selectServer(services, existing);
    services.session.notice("info", `MCP server ${known.id} is ${existing.status} · use /mcp manage ${known.id}`);
    return;
  }
  await completeSetup(services, await installKnownServer(services, known), known.oauth);
}

async function pickMcp(services: AppServices, value: string): Promise<void> {
  if (value === ADD_VALUE) return addCommand(services, "");
  if (value === GUIDED_VALUE) return addCommand(services, "guided");
  if (value === SETUP_VALUE) return openSetupPicker(services);
  if (value === BURP_DAST_VALUE) return addBurpDast(services);
  if (value === ALL_VALUE) return allCommand(services);
  if (value === OFF_VALUE) return offCommand(services);
  if (value.startsWith(KNOWN_PREFIX)) return addKnownServer(services, value.slice(KNOWN_PREFIX.length));
  if (value.startsWith(LOGIN_PREFIX)) return loginCommand(services, value.slice(LOGIN_PREFIX.length));
  if (value.startsWith(REPAIR_PREFIX)) return repairMcpConfigFile(services, value.slice(REPAIR_PREFIX.length));
  if (value.startsWith(FIX_PREFIX)) return manageCommand(services, value.slice(FIX_PREFIX.length));
  const status = serverChoices(services.mcp.getState().snapshot).find((entry) => entry.name === value);
  if (!status) return;
  if (status.status === "ready" || status.status === "available") return activateServer(services, status);
  manageCommand(services, status.name);
}

function openPicker(services: AppServices): void {
  services.overlay.openPicker({
    title: mcpPickerTitle(services), searchDescription: true, twoLine: true, descriptionLines: SHORT_DESCRIPTION_LINES, options: mcpPickerOptions(services),
    preserveSelection: true, rowAction: { chord: "ctrl+o", hint: "ctrl+O manage server" },
  }, (value) => {
    services.overlay.close();
    void pickMcp(services, value).catch((error: unknown) => reportMcpError(services, error));
  }, (value) => {
    const name = pickerServerName(value);
    if (!name) return;
    services.overlay.close();
    manageCommand(services, name);
  });
}

function refreshOpenPicker(services: AppServices): void {
  const picker = services.overlay.activePicker();
  if (!picker?.request.options.some((option) => option.value === ADD_VALUE)) return;
  services.overlay.replacePickerOptions(mcpPickerOptions(services), mcpPickerTitle(services));
}

function manageCommand(services: AppServices, tail: string): void {
  const name = resolveConfiguredServer(services, tail)?.name ?? findSetupServer(services, tail)?.name;
  if (name && openServerMenu(services, name)) return;
  services.session.notice("warn", tail ? `no unique MCP server matching "${tail}"` : "usage: /mcp manage <server>");
}

async function reconnect(services: AppServices, query: string): Promise<void> {
  const status = requireServer(services, query, "reconnect");
  if (!status) return;
  if (await needsBuiltinSetup(services, status)) return configureServer(services, status);
  services.session.notice("info", `reconnecting MCP server ${status.name}…`);
  const state = await services.mcp.reconnect(status.name);
  const next = state.snapshot.statuses.find((candidate) => candidate.name === status.name);
  if (!next) {
    services.session.notice("warn", `MCP server ${status.name} unavailable`);
    return;
  }
  if (next.status !== "ready") {
    const detail = next.detail ?? `use /mcp manage ${status.name}`;
    services.session.notice("warn", zapWarning(next) ?? `MCP server ${status.name} ${next.status} · ${detail}`);
    return;
  }
  services.session.notice("info", `MCP server ${status.name} live · ${countLabel(next.toolCount, "tool")}`);
}

async function stopCommand(services: AppServices, tail: string): Promise<void> {
  const status = requireServer(services, tail, "stop");
  if (!status) return;
  if (status.status === "stopped") {
    services.session.notice("info", `MCP server ${status.name} is already stopped · /mcp start ${status.name} reconnects it`);
    return;
  }
  const state = await services.mcp.stopServer(status.name);
  services.session.notice(
    "info",
    `stopped MCP server ${status.name} · ${countLabel(status.toolCount, "tool")} removed from requests · ${state.activeToolCount} active · /mcp start ${status.name} reconnects it`,
  );
}

async function loginCommand(services: AppServices, tail: string): Promise<void> {
  const status = requireServer(services, tail, "login");
  if (status) await signInServer(services, status);
}

async function addBurpDast(services: AppServices): Promise<void> {
  const status = await setupBurpDast(services);
  if (status) selectServer(services, status);
}

async function addCommand(services: AppServices, tail: string): Promise<void> {
  if (isBurpDastServer(tail)) return addBurpDast(services);
  if (tail === "guided") return completeSetup(services, await guidedMcpServer(services), true);
  if (!tail || looksLikePastedServer(tail)) return completeSetup(services, await addPastedServer(services, tail));
  const existing = findSetupServer(services, tail);
  if (existing && "errors" in existing) return setupCommand(services, tail);
  if (existing?.source.kind === "clai-builtin") return activateServer(services, existing);
  await addKnownServer(services, tail);
}

async function setupCommand(services: AppServices, name: string): Promise<void> {
  if (!name) return openSetupPicker(services);
  if (isBurpDastServer(name)) return addBurpDast(services);
  const server = findSetupServer(services, name);
  if (!server) {
    services.session.notice("warn", `No unique configuration for ${name}. Use /mcp setup to choose the source or /mcp add to add it.`);
    return;
  }
  await configureServer(services, server);
}

function openSetupPicker(services: AppServices): void {
  const servers = setupServers(services);
  services.overlay.openPicker({
    title: "MCP setup · credentials and inputs",
    twoLine: true,
    descriptionLines: SHORT_DESCRIPTION_LINES,
    options: servers.map((server, index) => ({
      value: String(index), label: server.name,
      description: server.source.kind === "clai-builtin" ? `Built-in · ${server.source.path}` : server.source.path,
      group: "errors" in server ? "Needs values" : server.source.kind === "clai-builtin" ? "Built in" : "Configured",
    })),
  }, (value) => {
    services.overlay.close();
    const server = servers[Number(value)];
    if (server) void configureServer(services, server).catch((error: unknown) => reportMcpError(services, error));
  });
}

function locationsCommand(services: AppServices): void {
  openTextPager(services, "MCP configuration locations", locationLines(services).join("\n"));
}

function allCommand(services: AppServices): void {
  services.mcp.selectAll();
  services.session.notice("info", "MCP selection · all live servers · session only");
}

function offCommand(services: AppServices): void {
  services.mcp.selectOff();
  services.session.notice("info", "MCP tools off for this session");
}

function listCommand(services: AppServices): void {
  const state = services.mcp.getState();
  openTextPager(services, "MCP catalog", [
    ...locationLines(services),
    "",
    `Selection: ${selectionText(services)} · active tools: ${state.activeToolCount} · catalog: ${state.catalogSignature}`,
    `Refresh: ${state.refreshing ? "in progress" : "idle"}`,
    ...(state.error ? [`Runtime warning: ${state.error}`] : []),
    "",
    formatCatalog(state.snapshot),
  ].join("\n"));
}

function statusCommand(services: AppServices): void {
  const { snapshot, activeToolCount } = services.mcp.getState();
  openTextPager(services, "MCP status", [
    ...locationLines(services),
    "",
    `Selection: ${selectionText(services)} · ${activeToolCount} active tools`,
    "",
    formatStatuses(serverChoices(snapshot)),
    ...(snapshot.invalid.length ? ["", "Invalid configurations:"] : []),
    ...snapshot.invalid.map((entry) => `  ${entry.name} · ${entry.source.path} · ${entry.errors.join("; ")}`),
  ].join("\n"));
}

function toolsCommand(services: AppServices, tail: string): void {
  const server = tail ? requireServer(services, tail, "tools") : undefined;
  if (tail && !server) return;
  if (server && openToolBrowser(services, server.name)) return;
  const { tools } = services.mcp.getState().snapshot;
  const empty = server ? `No live tools are available from MCP server ${server.name}.` : "No live MCP tools are available.";
  const body = server?.status === "available" ? `Start this built-in with /mcp ${server.name} to list its tools.`
    : server || !tools.length ? empty : tools.map(formatToolLine).join("\n\n");
  openTextPager(services, server ? `MCP tools · ${server.name}` : "MCP tools", body);
}

async function refreshCommand(services: AppServices): Promise<void> {
  services.session.notice("info", "refreshing MCP configurations and live tools…");
  const state = await services.mcp.refresh({ force: true });
  const ready = state.snapshot.statuses.filter((status) => status.status === "ready").length;
  services.session.notice(
    state.error ? "warn" : "info",
    `MCP refresh · ${ready}/${state.snapshot.statuses.length} live · ${state.activeToolCount} active tools${state.error ? ` · ${state.error}` : ""}`,
  );
}

const MCP_SUBCOMMANDS = new Map<string, McpSubcommandHandler>([
  ["login", loginCommand],
  ["auth", loginCommand],
  ["signin", loginCommand],
  ["add", addCommand],
  ["new", addCommand],
  ["setup", setupCommand],
  ["manage", manageCommand],
  ["clear", clearMcpInputs],
  ["locations", locationsCommand],
  ["location", locationsCommand],
  ["paths", locationsCommand],
  ["all", allCommand],
  ["auto", allCommand],
  ["on", allCommand],
  ["off", offCommand],
  ["none", offCommand],
  ["list", listCommand],
  ["catalog", listCommand],
  ["status", statusCommand],
  ["tools", toolsCommand],
  ["refresh", refreshCommand],
  ["reload", refreshCommand],
  ["reconnect", reconnect],
  ["start", reconnect],
  ["stop", stopCommand],
  ["disconnect", stopCommand],
]);

async function runMcpCommand(services: AppServices, args: string): Promise<void> {
  const command = args.split(/\s+/, 1)[0]!.toLowerCase();
  const tail = args.slice(command.length).trim();
  if (!command) {
    openPicker(services);
    await services.mcp.ensureReady();
    refreshOpenPicker(services);
    return;
  }
  await services.mcp.ensureReady();
  const handler = MCP_SUBCOMMANDS.get(command);
  if (handler) return handler(services, tail);
  const exact = findSetupServer(services, args);
  if (exact && "errors" in exact) return setupCommand(services, args);
  const status = resolveConfiguredServer(services, args);
  if (!status) {
    services.session.notice("warn", `no unique MCP server matching "${args}" · use /mcp to browse or /mcp list for details`);
    return;
  }
  await activateServer(services, status);
}

export async function handleMcp(services: AppServices, invocation: CommandInvocation): Promise<void> {
  await runMcpCommand(services, invocation.args.trim()).catch((error: unknown) => reportMcpError(services, error));
}

import { displayMcpConfigPath, projectMcpConfigPath } from "../../mcp/config-file.js";
import { serverChoices } from "../../mcp/format.js";
import { KNOWN_MCP_SERVERS, type KnownMcpServer } from "../../mcp/known-servers.js";
import { MCP_SOURCE_LABELS, type McpConfigSource, type McpInvalidServer, type McpServerStatus, type McpTransportKind } from "../../mcp/types.js";
import type { AppServices } from "../bootstrap/composition-root.js";
import type { PickerOption } from "../rendering/picker-filter.js";
import { canSignIn, countLabel } from "./mcp-connect.js";
import { isManagedSource } from "./mcp-reconfigure.js";

export const ADD_VALUE = "__mcp_add__";
export const GUIDED_VALUE = "__mcp_guided__";
export const SETUP_VALUE = "__mcp_setup__";
export const BURP_DAST_VALUE = "__mcp_burp_dast__";
export const KNOWN_PREFIX = "__mcp_known__:";
export const LOGIN_PREFIX = "__mcp_login__:";
export const FIX_PREFIX = "__mcp_fix__:";
export const REPAIR_PREFIX = "__mcp_repair__:";
export const ALL_VALUE = "__mcp_all__";
export const OFF_VALUE = "__mcp_off__";

const CHAT = "Tools in this chat";
const ATTENTION = "Needs attention";
const CONNECTED = "Connected";
const IDLE = "Not running";
const BUILT_IN = "Built in · start when needed";
const ADD = "Add a server";
const CATALOG = "Popular servers";

const TRANSPORT_LABELS: Readonly<Record<McpTransportKind, string>> = {
  stdio: "local program (stdio)",
  http: "remote (HTTP)",
  sse: "remote (SSE)",
};

const STATUS_STYLE: Record<McpServerStatus["status"], { group: string; icon: string; tone: PickerOption["tone"]; text: string }> = {
  ready: { group: CONNECTED, icon: "●", tone: "success", text: "Ready" },
  connecting: { group: CONNECTED, icon: "⟳", tone: "warn", text: "Connecting" },
  degraded: { group: ATTENTION, icon: "◐", tone: "warn", text: "Connected with problems" },
  error: { group: ATTENTION, icon: "✗", tone: "error", text: "Could not connect" },
  disabled: { group: IDLE, icon: "■", tone: "muted", text: "Turned off in its config" },
  stopped: { group: IDLE, icon: "■", tone: "muted", text: "Stopped for this session" },
  available: { group: BUILT_IN, icon: "→", tone: "accent", text: "Built in" },
};

export function pickerServerName(value: string): string | undefined {
  if (value.startsWith(LOGIN_PREFIX)) return value.slice(LOGIN_PREFIX.length);
  if (value.startsWith(FIX_PREFIX)) return value.slice(FIX_PREFIX.length);
  return value.startsWith("__mcp_") ? undefined : value;
}

function statusDescription(status: McpServerStatus): string {
  if (status.status === "available") return [status.source.path, status.detail].filter(Boolean).join("\n");
  const parts = [
    STATUS_STYLE[status.status].text,
    ...(status.status === "ready" ? [countLabel(status.toolCount, "tool")] : []),
    TRANSPORT_LABELS[status.transport],
    MCP_SOURCE_LABELS[status.source.kind],
  ];
  return [parts.join(" · "), status.status === "stopped" ? undefined : status.detail].filter(Boolean).join("\n");
}

function serverOption(services: AppServices, status: McpServerStatus): PickerOption {
  const { selection } = services.mcp.getState();
  const { group, icon, tone } = STATUS_STYLE[status.status];
  if (canSignIn(services, status)) {
    return {
      value: `${LOGIN_PREFIX}${status.name}`, label: `sign in · ${status.name}`,
      description: `OAuth sign-in · ${status.status}${status.detail ? `\n${status.detail}` : ""}`,
      group: ATTENTION, icon: "→", tone: "warn",
    };
  }
  return {
    value: status.name, label: status.name, description: statusDescription(status),
    active: selection.mode === "servers" && selection.serverNames.includes(status.name),
    group, icon, tone,
  };
}

function invalidOption(services: AppServices, server: McpInvalidServer): PickerOption {
  const fields = services.mcp.inputs.find(server.name, server.source.path)?.fields ?? [];
  const missing = fields.filter((field) => !field.available).map((field) => field.description || field.id);
  const problem = missing.length ? `Needs ${missing.join(", ")}` : server.errors.join("; ");
  const listed = missing.length ? [`Needs ${countLabel(missing.length, "value")}:`, ...missing.map((item) => `- ${item}`)] : server.errors;
  return {
    value: `${FIX_PREFIX}${server.name}`, label: `finish setup · ${server.name}`,
    description: `${problem} · ${MCP_SOURCE_LABELS[server.source.kind]}`,
    fullText: [...listed, "", `Defined in ${server.source.path}`].join("\n"),
    group: ATTENTION, icon: "✗", tone: "error",
  };
}

function repairOption(source: McpConfigSource): PickerOption {
  return {
    value: `${REPAIR_PREFIX}${source.path}`, label: `fix ${displayMcpConfigPath(source.path)}`,
    description: "clai cannot read this file, so its servers are missing and new ones cannot be saved to it",
    group: ATTENTION, icon: "✗", tone: "error",
  };
}

function requirements(server: KnownMcpServer): string {
  const needs = server.secrets.filter((field) => !field.optional).map((field) => field.label);
  if (needs.length) return `Needs: ${needs.join(", ")}`;
  if (server.oauth) return "Browser sign-in";
  return server.requires ? `Needs ${server.requires}` : "No setup needed";
}

function catalogOptions(configured: ReadonlySet<string>): PickerOption[] {
  return KNOWN_MCP_SERVERS
    .filter((server) => !configured.has(server.id) && !configured.has(server.title.toLowerCase()))
    .map((server) => ({
      value: `${KNOWN_PREFIX}${server.id}`, label: `add ${server.title}`,
      description: `${server.summary}\n${requirements(server)}`, group: CATALOG, icon: "+", tone: "accent",
    }));
}

function chatOptions(services: AppServices): PickerOption[] {
  const { selection, snapshot } = services.mcp.getState();
  return [
    { value: OFF_VALUE, label: "MCP tools off", description: "Default. Mention @mcp:<server> in a prompt to use one server",
      active: selection.mode === "off", group: CHAT, icon: "○", tone: "muted" },
    { value: ALL_VALUE, label: "all live servers", description: `Offer all ${countLabel(snapshot.tools.length, "connected tool")} for the rest of this session`,
      active: selection.mode === "all", group: CHAT, icon: "●", tone: "success" },
  ];
}

function addOptions(): PickerOption[] {
  return [
    { value: ADD_VALUE, label: "add MCP server", description: "Paste a JSON definition, a server URL or a launch command. Asks for any missing keys",
      group: ADD, icon: "+", tone: "accent" },
    { value: GUIDED_VALUE, label: "add MCP server · guided", description: "Answer a few questions: address or program, then token, header or browser sign-in",
      group: ADD, icon: "+", tone: "accent" },
    { value: BURP_DAST_VALUE, label: "set up Burp Suite DAST", description: "Read-only scan status and findings. Needs your dashboard address and an API key",
      group: ADD, icon: "+", tone: "accent" },
    { value: SETUP_VALUE, label: "configure credentials and inputs", description: "Enter or replace saved keys for any configured server",
      group: ADD, icon: "→", tone: "accent" },
  ];
}

export function mcpPickerTitle(services: AppServices): string {
  const { snapshot, activeToolCount, refreshing } = services.mcp.getState();
  const ready = snapshot.statuses.filter((status) => status.status === "ready").length;
  const progress = refreshing ? " · connecting…" : snapshot.createdAt === 0 ? " · discovering…" : "";
  return `MCP · ${displayMcpConfigPath(projectMcpConfigPath())} · ${ready}/${snapshot.statuses.length} live · ${activeToolCount} active tools${progress}`;
}

export function mcpPickerOptions(services: AppServices): PickerOption[] {
  const { snapshot } = services.mcp.getState();
  const servers = [
    ...(snapshot.unreadable ?? []).filter((source) => isManagedSource(services, source)).map(repairOption),
    ...serverChoices(snapshot).map((status) => serverOption(services, status)),
    ...snapshot.invalid.map((server) => invalidOption(services, server)),
  ];
  const configured = new Set([...snapshot.statuses, ...snapshot.invalid].map(({ name }) => name.toLowerCase()));
  const inGroups = (...groups: string[]): PickerOption[] =>
    groups.flatMap((group) => servers.filter((option) => option.group === group));
  return [
    ...chatOptions(services),
    ...inGroups(ATTENTION, CONNECTED, IDLE),
    ...addOptions(),
    ...inGroups(BUILT_IN),
    ...catalogOptions(configured),
  ];
}

import {
  decodeMcpServerSnippet, displayMcpConfigPath, projectMcpConfigPath, userMcpConfigPath,
  writeProjectMcpServer, writeUserMcpServer, type McpServerSnippet,
} from "../../mcp/config-file.js";
import { separateMcpInputs } from "../../mcp/import-inputs.js";
import type { McpInputValues } from "../../mcp/input-vault.js";
import { planKnownMcpInstall, type KnownMcpServer } from "../../mcp/known-servers.js";
import { formatMcpToken } from "../../mcp/mentions.js";
import type { McpInputTarget } from "../../mcp/server-inputs.js";
import type { McpServerStatus } from "../../mcp/types.js";
import type { AppServices } from "../bootstrap/composition-root.js";
import { chooseMcpOption, collectMcpFields, mcpFieldNames, publicMcpField } from "./mcp-inputs.js";
import { refreshMcpServer } from "./mcp-setup.js";

const ADD_TEMPLATE = `{
  "docs": {
    "command": "docs-server",
    "env": { "API_KEY": "\${input:key}" }
  }
}`;

async function persist(
  services: AppServices,
  target: McpInputTarget,
  snippet: McpServerSnippet,
  values: McpInputValues,
) {
  const { workspaceFolder, homeDir, env, vault } = services.mcp.inputs;
  const previous = vault.get(target.id);
  const write = target.path === userMcpConfigPath(homeDir) ? writeUserMcpServer : writeProjectMcpServer;
  const text = JSON.stringify({ servers: { [snippet.name]: snippet.entry } });
  if (Object.keys(values).length) await vault.save(target.id, values);
  const options = { workspaceFolder, env, homeDir, values };
  const written = await write(text, options);
  if (!written.ok) {
    if (Object.keys(values).length) await vault.save(target.id, previous);
    throw new Error(`${written.displayPath} · ${written.error}`);
  }
  return written;
}

async function install(
  services: AppServices,
  snippet: McpServerSnippet,
  path: string,
  supplied: McpInputValues,
): Promise<McpServerStatus | undefined> {
  const { name, entry } = snippet;
  const inputs = services.mcp.inputs;
  const target = inputs.prepare(name, path, entry);
  const initial = { ...inputs.vault.get(target.id), ...supplied };
  const missing = target.fields.filter((field) => !field.available && !initial[field.key]);
  const values = await collectMcpFields(services, target, missing, initial);
  if (!values) return;
  const validation = target.validate(values);
  if (!validation.ok) throw new Error(validation.errors.join("; "));
  const toast = services.toast.show(`adding MCP server ${name}…`, { level: "info", sticky: true });
  try {
    const written = await persist(services, target, snippet, values);
    const status = await refreshMcpServer(services, name);
    const action = written.replaced ? "updated" : "added";
    const result = `${action} MCP server ${name} in ${written.displayPath}`;
    if (!status || status.source.path !== path) {
      services.session.notice("warn", `${result} · not active · check /mcp status for conflicting or invalid configurations`);
      return;
    }
    if (status.status === "ready") {
      services.session.notice("info", `${result} · use ${formatMcpToken(name)} in your prompt · ${status.toolCount} tools`);
    } else {
      services.session.notice("warn", `${result} · ${status.status} · ${status.detail ?? `use /mcp setup ${name}`}`);
    }
    return status;
  } finally {
    services.toast.dismiss(toast);
  }
}

async function requestJson(services: AppServices, path: string, draft: string, error?: string) {
  return services.overlay.openTextEditor({
    title: error ? "Add MCP server · fix and retry" : "Add MCP server",
    prompt: error ?? `One named JSON server for ${displayMcpConfigPath(path)}. Use \${input:key} instead of a secret; enter it next.`,
    placeholder: ADD_TEMPLATE,
    submitLabel: "add server",
    ...(draft ? { initialValue: draft } : {}),
  });
}

export async function addJsonServer(services: AppServices, supplied: string) {
  const path = projectMcpConfigPath(services.mcp.inputs.workspaceFolder);
  let draft = supplied.trim() || await requestJson(services, path, "");
  while (draft?.trim()) {
    const decoded = decodeMcpServerSnippet(draft);
    if (!decoded.ok) {
      draft = await requestJson(services, path, draft, decoded.error);
      continue;
    }
    const { entry, values } = separateMcpInputs(decoded.snippet);
    const snippet = { name: decoded.snippet.name, entry };
    const target = services.mcp.inputs.prepare(snippet.name, path, entry);
    if (target.validation.ok || target.fields.some((field) => !field.available)) {
      return install(services, snippet, path, values);
    }
    draft = await requestJson(services, path, draft, target.validation.errors.join("; "));
  }
  return undefined;
}

export async function installKnownServer(services: AppServices, server: KnownMcpServer) {
  const inputs = services.mcp.inputs;
  const collected: Record<string, string> = {};
  for (const field of server.secrets) {
    if (inputs.env[field.env]) continue;
    if (field.optional) {
      const choice = await chooseMcpOption(services, field.label, ["Use default", "Enter value"]);
      if (!choice) return;
      if (choice === "Use default") continue;
    }
    const value = await services.overlay.openSecret({
      title: `${server.title} · ${field.env}`,
      prompt: `${field.label}${field.hint ? ` · ${field.hint}` : ""} · saved encrypted locally`,
      reveal: !field.password,
    });
    if (!value?.trim()) return;
    collected[field.env] = value.trim();
  }
  const { workspaceFolder, homeDir } = inputs;
  const plan = planKnownMcpInstall(server, { env: { ...inputs.env, ...collected }, workspaceFolder });
  const values = Object.fromEntries(Object.entries(collected).map(([key, value]) => [`env:${key}`, value]));
  const path = Object.keys(values).length ? userMcpConfigPath(homeDir) : projectMcpConfigPath(workspaceFolder);
  return install(services, { name: server.id, entry: plan.entry }, path, values);
}

function references(names: string[]): Record<string, string> {
  return Object.fromEntries(names.map((name) => [name, `\${input:${name}}`]));
}

async function localEntry(services: AppServices) {
  const text = await services.overlay.openTextEditor({
    title: "Local MCP server", prompt: "First line: executable. One argument per following line, without shell quotes. Use ${input:key} for secrets.",
    placeholder: "npx\n-y\npackage-name", submitLabel: "continue",
  });
  if (!text?.trim()) return;
  const [command, ...args] = text.trim().split(/\r?\n/);
  const mode = await chooseMcpOption(services, "Does the server require environment variables?", ["No", "Enter variables"]);
  if (!mode) return;
  if (mode === "No") return { command, args };
  const names = await mcpFieldNames(services, true);
  return names ? { command, args, env: references(names) } : undefined;
}

async function remoteEntry(services: AppServices, type: string) {
  const url = await publicMcpField(services, "MCP endpoint", "Enter the full HTTP(S) URL. Use ${input:key} for sensitive values, not the key itself.");
  if (!url) return;
  const method = await chooseMcpOption(services, "How does this server authenticate?", ["Bearer token", "Custom headers", "OAuth", "No authentication"]);
  if (!method) return;
  if (method === "Bearer token") return { type, url, auth: { kind: "bearer", token: "${input:token}" } };
  if (method === "Custom headers") {
    const names = await mcpFieldNames(services, false);
    return names ? { type, url, auth: { kind: "header", headers: references(names) } } : undefined;
  }
  return { type, url, auth: { kind: method === "OAuth" ? "oauth" : "none" } };
}

export async function guidedMcpServer(services: AppServices) {
  const mode = await chooseMcpOption(services, "MCP transport", ["Streamable HTTP", "Legacy SSE", "Local program"]);
  if (!mode) return;
  const name = await publicMcpField(services, "MCP server name", "Choose a unique name without spaces.");
  if (!name) return;
  const { snapshot } = services.mcp.getState();
  const existing = [...snapshot.statuses, ...snapshot.available ?? [], ...snapshot.invalid, ...snapshot.shadowed];
  if (existing.some((item) => item.name.toLowerCase() === name.toLowerCase())) throw new Error(`Already configured. Use /mcp setup ${name}.`);
  const type = mode === "Legacy SSE" ? "sse" : "http";
  const entry = mode === "Local program" ? await localEntry(services) : await remoteEntry(services, type);
  if (!entry) return;
  return install(services, { name, entry }, projectMcpConfigPath(services.mcp.inputs.workspaceFolder), {});
}

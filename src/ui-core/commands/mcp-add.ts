import {
  displayMcpConfigPath, projectMcpConfigPath, userMcpConfigPath,
  writeProjectMcpServer, writeUserMcpServer, type McpServerSnippet,
} from "../../mcp/config-file.js";
import { isCredentialName, separateMcpInputs } from "../../mcp/import-inputs.js";
import type { McpInputValues } from "../../mcp/input-vault.js";
import { planKnownMcpInstall, type KnownMcpAccessLevel, type KnownMcpServer } from "../../mcp/known-servers.js";
import { formatMcpToken } from "../../mcp/mentions.js";
import { directRemoteEntry, parsePastedServer, type PastedServer } from "../../mcp/pasted-server.js";
import type { McpInputTarget } from "../../mcp/server-inputs.js";
import type { McpServerStatus } from "../../mcp/types.js";
import type { AppServices } from "../bootstrap/composition-root.js";
import { linkActions } from "../mcp/link-actions.js";
import { ensureUsableMcpConfig } from "./mcp-config-repair.js";
import { chooseAuthentication, references, withAuthentication } from "./mcp-auth.js";
import { chooseMcpOption, collectMcpFields, mcpFieldNames, publicMcpField } from "./mcp-inputs.js";
import { refreshMcpServer } from "./mcp-setup.js";

type Entry = McpServerSnippet["entry"];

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

export async function installMcpServer(
  services: AppServices,
  snippet: McpServerSnippet,
  path: string,
  supplied: McpInputValues,
  options: { readonly reuseSaved: boolean } = { reuseSaved: true },
): Promise<McpServerStatus | undefined> {
  const { name, entry } = snippet;
  const inputs = services.mcp.inputs;
  if (!await ensureUsableMcpConfig(services, path)) return;
  const target = inputs.prepare(name, path, entry);
  const initial = { ...(options.reuseSaved ? inputs.vault.get(target.id) : {}), ...supplied };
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
    if (status.authRequired || services.mcp.needsSignIn(name)) {
      services.session.notice("info", `${result} · it needs you to sign in`);
    } else if (status.status === "ready") {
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
    prompt: error ?? `Paste a JSON definition, a server URL or a launch command. It is saved to ${displayMcpConfigPath(path)}. clai asks for missing keys next and stores keys encrypted, not in the file.`,
    placeholder: ADD_TEMPLATE,
    submitLabel: "add server",
    ...(draft ? { initialValue: draft } : {}),
  });
}

async function preferDirectConnection(services: AppServices, entry: Entry): Promise<Entry | undefined> {
  const direct = directRemoteEntry(entry);
  if (!direct) return entry;
  const choice = await chooseMcpOption(services, "This definition reaches a remote server through the mcp-remote bridge.", [
    { label: "Connect directly", description: "Recommended. clai signs in itself, including over SSH." },
    { label: "Keep the bridge", description: "Run mcp-remote exactly as pasted" },
  ]);
  if (!choice) return;
  return choice === "Connect directly" ? direct : entry;
}

async function fillEmptyCredentials(services: AppServices, entry: Entry): Promise<Entry | undefined> {
  const field = entry.env ? "env" : "environment";
  const env = entry[field];
  if (!env || typeof env !== "object") return entry;
  const filled: Entry = { ...env };
  for (const [key, value] of Object.entries(filled)) {
    if (value !== "" || !isCredentialName(key)) continue;
    const choice = await chooseMcpOption(services, `${key} is empty in this definition.`, ["Enter value", "Leave empty"]);
    if (!choice) return;
    if (choice === "Enter value") filled[key] = `\${input:${key}}`;
  }
  return { ...entry, [field]: filled };
}

async function preparePasted(services: AppServices, pasted: Extract<PastedServer, { ok: true }>) {
  const direct = await preferDirectConnection(services, pasted.snippet.entry);
  const entry = direct && await fillEmptyCredentials(services, direct);
  if (!entry) return;
  const name = pasted.named ? pasted.snippet.name
    : await publicMcpField(services, "MCP server name", "Choose a short name without spaces.", pasted.snippet.name);
  return name ? { name, ...separateMcpInputs({ name, entry }) } : undefined;
}

export async function addPastedServer(services: AppServices, supplied: string) {
  const { inputs } = services.mcp;
  const path = projectMcpConfigPath(inputs.workspaceFolder);
  let draft = supplied.trim() || await requestJson(services, path, "");
  while (draft?.trim()) {
    const pasted = parsePastedServer(draft, inputs.env);
    if (!pasted.ok) {
      draft = await requestJson(services, path, draft, pasted.error);
      continue;
    }
    const prepared = await preparePasted(services, pasted);
    if (!prepared) return;
    const { values, ...snippet } = prepared;
    const target = inputs.prepare(snippet.name, path, snippet.entry);
    if (target.validation.ok || target.fields.some((field) => !field.available)) {
      return installMcpServer(services, snippet, path, values);
    }
    draft = await requestJson(services, path, draft, target.validation.errors.join("; "));
  }
  return undefined;
}

export async function chooseAccessLevel(services: AppServices, server: KnownMcpServer): Promise<KnownMcpAccessLevel | undefined> {
  const levels = server.accessLevels ?? [];
  const choice = await chooseMcpOption(services, `What may clai do in ${server.title}?`, levels);
  return levels.find(({ label }) => label === choice);
}

function setupLink(services: AppServices, hint: string | undefined) {
  if (!hint || !/^https:\/\//.test(hint)) return undefined;
  return linkActions(hint, {
    clipboard: services.ports.clipboard,
    notify: (message) => services.toast.show(message, { level: "info" }),
  });
}

export async function installKnownServer(services: AppServices, server: KnownMcpServer) {
  const inputs = services.mcp.inputs;
  const { workspaceFolder, homeDir } = inputs;
  const needsSecrets = server.secrets.some((field) => !field.optional && !inputs.env[field.env]);
  const expected = needsSecrets ? userMcpConfigPath(homeDir) : projectMcpConfigPath(workspaceFolder);
  if (!await ensureUsableMcpConfig(services, expected)) return;
  const collected: Record<string, string> = {};
  const access = server.accessLevels ? await chooseAccessLevel(services, server) : undefined;
  if (server.accessLevels && !access) return;
  for (const field of server.secrets) {
    if (inputs.env[field.env]) continue;
    if (field.optional) {
      const choice = await chooseMcpOption(services, field.label, ["Use default", "Enter value"]);
      if (!choice) return;
      if (choice === "Use default") continue;
    }
    const value = await services.overlay.openSecret({
      title: `${server.title} · ${field.env}`,
      prompt: `${field.label}${field.hint ? `\n${field.hint}` : ""}\nSaved encrypted locally.`,
      reveal: !field.password,
      actions: setupLink(services, field.hint),
    });
    if (!value?.trim()) return;
    collected[field.env] = value.trim();
  }
  const plan = planKnownMcpInstall(server, { env: { ...inputs.env, ...collected }, workspaceFolder, access });
  const values = Object.fromEntries(Object.entries(collected).map(([key, value]) => [`env:${key}`, value]));
  const path = Object.keys(values).length ? userMcpConfigPath(homeDir) : projectMcpConfigPath(workspaceFolder);
  return installMcpServer(services, { name: server.id, entry: plan.entry }, path, values);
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
  const plan = await chooseAuthentication(services, "How does this server authenticate?");
  return plan ? withAuthentication({ type, url }, plan) : undefined;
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
  return installMcpServer(services, { name, entry }, projectMcpConfigPath(services.mcp.inputs.workspaceFolder), {});
}

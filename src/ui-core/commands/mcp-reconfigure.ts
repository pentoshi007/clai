import { projectMcpConfigPath, removeMcpServer, userMcpConfigPath, type McpServerSnippet } from "../../mcp/config-file.js";
import { separateMcpInputs } from "../../mcp/import-inputs.js";
import type { McpInputValues } from "../../mcp/input-vault.js";
import type { KnownMcpServer } from "../../mcp/known-servers.js";
import type { McpSignInNeed } from "../../mcp/auth/sign-in-error.js";
import type { McpConfigSource, McpServerStatus } from "../../mcp/types.js";
import type { AppServices } from "../bootstrap/composition-root.js";
import { chooseAccessLevel, installMcpServer } from "./mcp-add.js";
import { asEntry, chooseAuthentication, ownOAuthClient, withAuthentication, type AuthenticationPlan } from "./mcp-auth.js";

type Entry = McpServerSnippet["entry"];
export type McpServerRef = { readonly name: string; readonly source: McpConfigSource };

export function isManagedSource(services: AppServices, source: McpConfigSource): boolean {
  const { workspaceFolder, homeDir } = services.mcp.inputs;
  return source.path === userMcpConfigPath(homeDir) || source.path === projectMcpConfigPath(workspaceFolder);
}

function reusableValues(values: McpInputValues, renewed: unknown): McpInputValues {
  const asked = JSON.stringify(renewed) ?? "";
  return Object.fromEntries(Object.entries(values)
    .filter(([key]) => /^(?:input|env):/.test(key) && !asked.includes(`\${${key}}`)));
}

async function reconfigure(
  services: AppServices,
  server: McpServerRef,
  change: (entry: Entry) => Entry,
  renewed?: unknown,
): Promise<McpServerStatus | undefined> {
  const { inputs } = services.mcp;
  const target = inputs.find(server.name, server.source.path);
  const current = asEntry(target?.entry);
  if (!target || !current) throw new Error(`Run /mcp refresh before changing ${server.name}.`);
  const path = isManagedSource(services, server.source) ? server.source.path : projectMcpConfigPath(inputs.workspaceFolder);
  const { entry, values } = separateMcpInputs({ name: server.name, entry: change(structuredClone(current)) });
  const supplied = { ...reusableValues(inputs.vault.get(target.id), renewed), ...values };
  const status = await installMcpServer(services, { name: server.name, entry }, path, supplied, { reuseSaved: false });
  const replaced = inputs.find(server.name, server.source.path)?.id !== target.id;
  if (status && replaced) await inputs.vault.save(target.id, {});
  return status;
}

async function restartSignIn(services: AppServices, status: McpServerStatus | undefined): Promise<McpServerStatus | undefined> {
  if (!status) return undefined;
  const { snapshot } = await services.mcp.signOut(status.name);
  return snapshot.statuses.find(({ name }) => name === status.name);
}

async function applyAuthentication(
  services: AppServices,
  server: McpServerRef,
  plan: AuthenticationPlan,
): Promise<McpServerStatus | undefined> {
  const status = await reconfigure(services, server, (entry) => withAuthentication(entry, plan), plan.auth);
  return plan.auth.kind === "oauth" ? restartSignIn(services, status) : status;
}

export async function changeAuthentication(
  services: AppServices,
  server: McpServerRef,
  need?: McpSignInNeed,
): Promise<McpServerStatus | undefined> {
  const plan = need === "client" ? await ownOAuthClient(services)
    : await chooseAuthentication(services, `How should clai sign in to ${server.name}?`, { oauth: need !== "credentials" });
  return plan ? applyAuthentication(services, server, plan) : undefined;
}

export async function changeAccess(
  services: AppServices,
  server: McpServerRef,
  known: KnownMcpServer,
): Promise<McpServerStatus | undefined> {
  const level = await chooseAccessLevel(services, known);
  if (!level) return;
  const status = await reconfigure(services, server, (entry) =>
    ({ ...entry, auth: { ...asEntry(entry.auth), scopes: [...level.scopes] } }));
  return restartSignIn(services, status);
}

export async function removeServer(services: AppServices, server: McpServerRef): Promise<void> {
  const { inputs } = services.mcp;
  const target = inputs.find(server.name, server.source.path);
  await services.mcp.signOut(server.name, { reconnect: false });
  await removeMcpServer(server.source.path, server.name);
  if (target) await inputs.vault.save(target.id, {});
  await services.mcp.refresh();
}

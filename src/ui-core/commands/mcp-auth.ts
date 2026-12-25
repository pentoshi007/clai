import type { McpServerSnippet } from "../../mcp/config-file.js";
import { readInputs } from "../../mcp/substitution.js";
import type { McpInputDefinition } from "../../mcp/types.js";
import type { AppServices } from "../bootstrap/composition-root.js";
import { chooseMcpOption, mcpFieldNames, publicMcpField, type McpChoice } from "./mcp-inputs.js";

type Entry = McpServerSnippet["entry"];

export interface AuthenticationPlan {
  readonly auth: Entry;
  readonly inputs?: readonly McpInputDefinition[] | undefined;
}

const BEARER: McpChoice = { label: "Bearer token", description: "Paste an access token or API key. Works everywhere, including over SSH." };
const HEADERS: McpChoice = { label: "Custom headers", description: "For services that expect a key in a named header, such as X-API-Key." };
const OAUTH: McpChoice = { label: "OAuth", description: "Sign in with your browser, a device code, or a link you open on another device." };
const OWN_CLIENT: McpChoice = { label: "OAuth with my own client", description: "Enter a client ID, and a secret if you have one, from the service's developer console." };
const NO_AUTH: McpChoice = { label: "No authentication", description: "The server is public or trusts your network." };
const DEFAULT_CALLBACK_PORT = "8765";

export function reference(key: string): string {
  return `\${input:${key}}`;
}

export function references(names: readonly string[]): Record<string, string> {
  return Object.fromEntries(names.map((name) => [name, reference(name)]));
}

async function redirectPort(services: AppServices): Promise<{ callbackPort?: number } | undefined> {
  const mode = await chooseMcpOption(services, "Which redirect address does your OAuth client allow?", [
    { label: "Any local port", description: "Desktop or native app clients" },
    { label: "Fixed port", description: "Web clients that need an exact address registered" },
  ]);
  if (!mode) return;
  if (mode === "Any local port") return {};
  const text = await publicMcpField(services, "Redirect port",
    "Register http://127.0.0.1:<port>/callback with the service, using the port you enter here.", DEFAULT_CALLBACK_PORT);
  if (!text) return;
  const callbackPort = Number(text);
  if (!Number.isInteger(callbackPort) || callbackPort < 1 || callbackPort > 65535) throw new Error("Enter a port between 1 and 65535.");
  return { callbackPort };
}

async function requestedScopes(services: AppServices): Promise<{ scopes?: string[] } | undefined> {
  const mode = await chooseMcpOption(services, "Which permissions should clai request?", [
    { label: "Service defaults", description: "Let the server decide" },
    { label: "Enter scopes", description: "Only the scopes you list" },
  ]);
  if (!mode) return;
  if (mode === "Service defaults") return {};
  const text = await publicMcpField(services, "OAuth scopes", "Separate scopes with spaces or commas.");
  return text ? { scopes: text.split(/[,\s]+/).filter(Boolean) } : undefined;
}

export async function ownOAuthClient(services: AppServices): Promise<AuthenticationPlan | undefined> {
  const kind = await chooseMcpOption(services, "Does your OAuth client have a secret?", ["Yes", "No, it is a public client"]);
  if (!kind) return;
  const redirect = await redirectPort(services);
  if (!redirect) return;
  const permissions = await requestedScopes(services);
  if (!permissions) return;
  const secret = kind === "Yes";
  return {
    auth: {
      kind: "oauth",
      clientId: reference("oauth-client-id"),
      clientSecret: secret ? reference("oauth-client-secret") : undefined,
      ...redirect,
      ...permissions,
    },
    inputs: [
      { id: "oauth-client-id", description: "OAuth client ID", password: false },
      ...(secret ? [{ id: "oauth-client-secret", description: "OAuth client secret", password: true }] : []),
    ],
  };
}

export async function chooseAuthentication(
  services: AppServices,
  question: string,
  options: { readonly oauth: boolean } = { oauth: true },
): Promise<AuthenticationPlan | undefined> {
  const method = await chooseMcpOption(services, question, [
    BEARER, HEADERS, ...(options.oauth ? [OAUTH, OWN_CLIENT] : []), NO_AUTH,
  ]);
  switch (method) {
    case "Bearer token":
      return { auth: { kind: "bearer", token: reference("token") } };
    case "Custom headers": {
      const names = await mcpFieldNames(services, false);
      return names ? { auth: { kind: "header", headers: references(names) } } : undefined;
    }
    case "OAuth":
      return { auth: { kind: "oauth", clientId: undefined, clientSecret: undefined } };
    case "OAuth with my own client":
      return ownOAuthClient(services);
    case "No authentication":
      return { auth: { kind: "none" } };
    default:
      return undefined;
  }
}

export function asEntry(value: unknown): Entry | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Entry : undefined;
}

export function withAuthentication(entry: Entry, plan: AuthenticationPlan): Entry {
  const { auth, oauth: _oauth, headers, inputs: _inputs, ...rest } = entry;
  const previous = plan.auth.kind === "oauth" ? asEntry(auth) : undefined;
  const replaced = new Set(["authorization", ...Object.keys(asEntry(plan.auth.headers) ?? {}).map((name) => name.toLowerCase())]);
  const kept = Object.entries(asEntry(headers) ?? {}).filter(([name]) => !replaced.has(name.toLowerCase()));
  const added = new Set(plan.inputs?.map(({ id }) => id));
  const inputs = [...readInputs(entry).filter(({ id }) => !added.has(id)), ...(plan.inputs ?? [])];
  return {
    ...rest,
    ...(kept.length ? { headers: Object.fromEntries(kept) } : {}),
    ...(inputs.length ? { inputs } : {}),
    auth: { ...(previous?.kind === "oauth" ? previous : {}), ...plan.auth },
  };
}

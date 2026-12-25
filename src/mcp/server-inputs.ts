import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { safeCwd } from "../os/cwd.js";
import { McpInputVault, type McpInputValues } from "./input-vault.js";
import { buildInputMap, readInputs, type McpSubstitutionContext } from "./substitution.js";
import type { McpDiscoveryOptions, McpHttpConfig, McpInputDefinition, McpServerConfig } from "./types.js";
import { validateServerEntry, validMcpHeader, type ServerValidation } from "./validation.js";

export type McpInputField = McpInputDefinition & { key: string; available: boolean };

export type McpInputTarget = {
  name: string;
  path: string;
  id: string;
  entry: unknown;
  destination: string;
  fields: readonly McpInputField[];
  validation: ServerValidation;
  validate: (values: McpInputValues) => ServerValidation;
};

function destination(entry: unknown, path: string): string {
  if (!entry || typeof entry !== "object") return path;
  if ("url" in entry && typeof entry.url === "string" && URL.canParse(entry.url)) {
    return new URL(entry.url).origin;
  }
  if (!("command" in entry)) return path;
  const command = Array.isArray(entry.command) ? entry.command[0] : entry.command;
  return typeof command === "string" ? `${command} · ${path}` : path;
}

function canonical(_key: string, value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
}

function profileId(name: string, path: string, entry: unknown, bindings: Record<string, unknown>): string {
  const data = JSON.stringify({ name, path, entry, bindings }, canonical);
  return createHash("sha256").update(data).digest("hex");
}

function valuesWithPrefix(values: McpInputValues, prefix: string): Record<string, string> {
  return Object.fromEntries(Object.entries(values)
    .filter(([key]) => key.startsWith(prefix))
    .map(([key, value]) => [key.slice(prefix.length), value]));
}

function withHeaders(config: McpHttpConfig, values: McpInputValues): McpHttpConfig {
  const extra = valuesWithPrefix(values, "header:");
  if (!values.bearer && !Object.keys(extra).length) return config;
  const merged = new Headers(config.headers);
  if (config.auth?.kind === "header") {
    for (const [key, value] of Object.entries(config.auth.headers)) merged.set(key, value);
  }
  for (const [key, value] of Object.entries(extra)) merged.set(key, value);
  if (values.bearer) {
    merged.delete("authorization");
    return { ...config, headers: Object.fromEntries(merged.entries()), auth: { kind: "bearer", token: values.bearer } };
  }
  return { ...config, headers: Object.fromEntries(merged.entries()), auth: { kind: "none" } };
}

function withOverrides(config: McpServerConfig, values: McpInputValues): McpServerConfig {
  if (config.transport !== "stdio") return withHeaders(config, values);
  return { ...config, env: { ...config.env, ...valuesWithPrefix(values, "variable:") } };
}

function invalidOverride([key, value]: [string, string]): boolean {
  if (key.startsWith("header:")) return !validMcpHeader(key.slice(7), value);
  if (key.startsWith("variable:")) return !/^[a-z_][a-z0-9_]*$/i.test(key.slice(9));
  if (key === "bearer") return !validMcpHeader("Authorization", value) || /\s/.test(value);
  return value.includes("\0");
}

function applyValues(validation: ServerValidation, values: McpInputValues): ServerValidation {
  if (!validation.ok) return validation;
  if (Object.entries(values).some(invalidOverride)) {
    return { ok: false, errors: ["Invalid MCP input. Check variable names, HTTP headers and token format."] };
  }
  const { server } = validation;
  const config = withOverrides(server.config, values);
  const secretValues = [...new Set([...server.secretValues, ...Object.values(values)])];
  return { ok: true, server: { ...server, config, secretValues } };
}

function inputField(key: string, available: boolean, context: McpSubstitutionContext): McpInputField {
  const id = key.slice(key.indexOf(":") + 1);
  const input = key.startsWith("input:") ? context.inputs.get(id) : undefined;
  return { ...input, id, key, available };
}

export class McpServerInputs {
  readonly vault: McpInputVault;
  readonly workspaceFolder: string;
  readonly homeDir: string;
  readonly env: McpSubstitutionContext["env"];
  private readonly targets = new Map<string, McpInputTarget>();

  constructor(options: McpDiscoveryOptions = {}) {
    this.env = options.env ?? process.env;
    this.workspaceFolder = resolve(options.workspaceFolder ?? safeCwd());
    const home = options.homeDir ?? this.env.CLAI_MCP_HOME;
    this.homeDir = resolve(home ?? homedir());
    this.vault = new McpInputVault(home);
  }

  async reload(): Promise<void> {
    await this.vault.load();
    this.targets.clear();
  }

  find(name: string, path: string): McpInputTarget | undefined {
    return this.targets.get(JSON.stringify([name, path]));
  }

  discover(name: string, path: string, entry: unknown, context: McpSubstitutionContext): ServerValidation {
    const target = this.prepare(name, path, entry, context);
    this.targets.set(JSON.stringify([name, path]), target);
    return target.validation;
  }

  prepare(name: string, path: string, entry: unknown, context?: McpSubstitutionContext): McpInputTarget {
    const base = context ?? { env: this.env, workspaceFolder: this.workspaceFolder, inputs: buildInputMap(readInputs(entry)) };
    const fields = new Map<string, McpInputField>();
    const bindings: Record<string, unknown> = {};
    const initial = validateServerEntry(name, entry, {
      ...base,
      onReference(key, available) {
        if (key === "workspaceFolder") {
          bindings[key] = base.workspaceFolder;
          return;
        }
        const field = inputField(key, available, base);
        fields.set(key, field);
        bindings[key] = [field, base.env[field.id]];
      },
    });
    const id = profileId(name, path, entry, bindings);
    const saved = this.vault.get(id);
    const validate = (values: McpInputValues) => applyValues(validateServerEntry(name, entry, { ...base, values }), values);
    const validation = Object.keys(saved).length ? validate(saved) : initial;
    return { name, path, id, entry, destination: destination(entry, path), fields: [...fields.values()], validation, validate };
  }
}

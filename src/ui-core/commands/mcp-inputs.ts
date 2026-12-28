import type { McpInputValues } from "../../mcp/input-vault.js";
import type { McpInputField, McpInputTarget } from "../../mcp/server-inputs.js";
import { validMcpHeader } from "../../mcp/validation.js";
import type { AppServices } from "../bootstrap/composition-root.js";
import { sanitizeDisplayText } from "../rendering/sanitize-display.js";

export type McpChoice = string | { readonly label: string; readonly description: string };

export async function chooseMcpOption(services: AppServices, question: string, choices: readonly McpChoice[]) {
  const options = choices.map((choice) => typeof choice === "string" ? { label: choice } : choice);
  const result = await services.overlay.openQuestions({ questions: [{
    header: "MCP", question, multiSelect: false, choicesOnly: true, options,
  }] });
  const selected = result?.[0]?.selected[0];
  return options.some(({ label }) => label === selected) ? selected : undefined;
}

export async function publicMcpField(services: AppServices, title: string, prompt: string, initialValue?: string) {
  return (await services.overlay.openSecret({ title, prompt, reveal: true, initialValue }))?.trim() || undefined;
}

function label(text: string): string {
  return sanitizeDisplayText(text).replace(/\s+/g, " ").slice(0, 160);
}

async function requestField(services: AppServices, target: McpInputTarget, field: McpInputField) {
  const title = `${label(target.name)} · ${label(field.id)}`;
  const description = label(field.description || field.key);
  const prompt = `${description} · ${label(target.destination)} · saved encrypted locally`;
  if (field.type === "pickString" && field.options?.length && !field.password) {
    return chooseMcpOption(services, prompt, field.options);
  }
  const value = await services.overlay.openSecret({ title, prompt, reveal: field.password === false });
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed;
}

export async function collectMcpFields(
  services: AppServices,
  target: McpInputTarget,
  fields: readonly McpInputField[],
  initial: McpInputValues = {},
): Promise<McpInputValues | undefined> {
  const values = { ...initial };
  for (const field of fields) {
    const value = await requestField(services, target, field);
    if (value === undefined) return undefined;
    values[field.key] = value;
  }
  return values;
}

export async function mcpFieldNames(services: AppServices, stdio: boolean): Promise<string[] | undefined> {
  const kind = stdio ? "Environment variable" : "HTTP header";
  const example = stdio ? "SERVICE_KEY, WORKSPACE_ID" : "X-API-Key, X-Tenant";
  const text = await publicMcpField(services, `${kind} names`, `Comma-separated names only, e.g. ${example}. Enter values next.`);
  if (!text) return undefined;
  const names = text.split(",").map((name) => name.trim());
  const valid = stdio ? (name: string) => /^[a-z_][a-z0-9_]*$/i.test(name) : (name: string) => validMcpHeader(name, "");
  const distinct = new Set(names.map((name) => stdio ? name : name.toLowerCase()));
  if (names.every(valid) && distinct.size === names.length) return names;
  throw new Error(`Enter unique ${kind.toLowerCase()} names without values.`);
}

async function privateOverrides(services: AppServices, target: McpInputTarget) {
  const { validation } = target;
  if (!validation.ok) throw new Error(validation.errors.join("; "));
  const stdio = validation.server.config.transport === "stdio";
  if (!stdio) {
    const kind = await chooseMcpOption(services, `Authentication for ${label(target.destination)}`, ["Bearer token", "Raw Authorization", "Custom headers"]);
    if (!kind) return;
    if (kind !== "Custom headers") {
      const key = kind === "Bearer token" ? "bearer" : "header:Authorization";
      const description = kind === "Bearer token" ? "Token without the Bearer prefix" : "Full Authorization header value";
      return collectMcpFields(services, target, [{ id: kind, key, description, available: false }]);
    }
  }
  const names = await mcpFieldNames(services, stdio);
  if (!names) return;
  const prefix = stdio ? "variable" : "header";
  return collectMcpFields(services, target, names.map((id) => ({ id, key: `${prefix}:${id}`, available: false })));
}

export async function configureMcpFields(services: AppServices, target: McpInputTarget): Promise<boolean> {
  const missing = target.fields.filter((field) => !field.available);
  const fields = !target.validation.ok && missing.length ? missing : target.fields;
  const values = fields.length
    ? await collectMcpFields(services, target, fields)
    : await privateOverrides(services, target);
  if (!values) return false;
  const validated = target.validate(values);
  if (!validated.ok) throw new Error(validated.errors.join("; "));
  await services.mcp.inputs.vault.save(target.id, values);
  return true;
}

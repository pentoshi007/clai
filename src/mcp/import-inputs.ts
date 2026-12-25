import type { McpServerSnippet } from "./config-file.js";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const credentialName = /key|token|secret|pass(word)?|credential|cookie|authorization|connection[_-]?string|dsn/i;

const PLACEHOLDERS: readonly RegExp[] = [
  /^<[^<>]+>$/,
  /^\[[\w .-]+\]$/,
  /^\{[\w .-]+\}$/,
  /^(?:your|insert|enter|replace|paste)(?:[-_ ].*)?$/i,
  /[-_ ]here$/i,
  /^(?:[a-z]{2,12}[-_])*(?:x{3,}|\*{3,}|\.{3,}|…)$/i,
  /^(?:api|access|secret|auth)?[-_ ]?(?:key|token)$/i,
  /^(?:changeme|todo)$/i,
];
const EMBEDDED_PLACEHOLDER = /<[A-Za-z][\w -]*>|\bYOUR_[A-Z0-9_]+\b|\b(?:[a-z]{2,12}[-_])+(?:\*{3,}|x{4,}\b)/g;
const AUTH_SCHEME = /^(?:Bearer|Basic|Token) /i;
const QUERY_PARAMETER = /([?&])([^=&#]+)=([^&#]*)/g;

export function isPlaceholder(value: string): boolean {
  return PLACEHOLDERS.some((pattern) => pattern.test(value.trim()));
}

export function isCredentialName(name: string): boolean {
  return credentialName.test(name);
}

function privateDefaults(inputs: unknown): Record<string, string> {
  const values: Record<string, string> = {};
  if (!Array.isArray(inputs)) return values;
  for (const input of inputs) {
    if (!record(input) || input.password !== true || typeof input.id !== "string") continue;
    if (typeof input.default !== "string" || input.default.includes("${")) continue;
    if (input.default) values[`input:${input.id}`] = input.default;
    delete input.default;
  }
  return values;
}

class PrivateInputs {
  private readonly claimed = new Set<string>();

  constructor(private readonly original: string, readonly values: Record<string, string>) {}

  private reference(name: string, value?: string): string {
    let id = name;
    let suffix = 1;
    while (this.original.includes(`input:${id}`) || this.claimed.has(id) || Object.hasOwn(this.values, `input:${id}`)) {
      id = `${name}-${suffix++}`;
    }
    this.claimed.add(id);
    if (value !== undefined) this.values[`input:${id}`] = value;
    return `\${input:${id}}`;
  }

  protect(literal: string, name: string, credential: boolean): string {
    if (!literal || literal.includes("${")) return literal;
    const scheme = AUTH_SCHEME.exec(literal)?.[0] ?? "";
    const secret = literal.slice(scheme.length);
    if (isPlaceholder(secret)) return `${scheme}${this.reference(name)}`;
    if (credential) return `${scheme}${this.reference(name, secret)}`;
    return literal.replace(EMBEDDED_PLACEHOLDER, (token) =>
      this.reference(token.replace(/[<>*]/g, "").trim().replace(/\s+/g, "-").replace(/[-_]+$/, "")));
  }

  protectKey(map: Record<string, unknown>, key: string, credential = true): void {
    const literal = map[key];
    if (typeof literal === "string") map[key] = this.protect(literal, key, credential);
  }

  protectUrl(url: string): string {
    const query = url.replace(QUERY_PARAMETER, (match: string, separator: string, name: string, value: string) => {
      const protectedValue = this.protect(value, name, isCredentialName(name));
      return protectedValue === value ? match : `${separator}${name}=${protectedValue}`;
    });
    return this.protect(query, "url", false);
  }

  protectArguments(args: readonly unknown[]): unknown[] {
    return args.map((argument, index) => {
      if (typeof argument !== "string") return argument;
      const previous = args[index - 1];
      const flag = typeof previous === "string" && previous.startsWith("-") ? previous.replace(/^-+/, "") : undefined;
      const pair = /^((?:--?)?[\w-]+)(=|:\s*)(.+)$/s.exec(argument);
      const isPair = pair && !argument.includes("://");
      if (isPair && (argument.startsWith("-") || flag !== undefined)) {
        const name = pair[1]!.replace(/^-+/, "");
        return `${pair[1]}${pair[2]}${this.protect(pair[3]!, name, isCredentialName(name))}`;
      }
      if (URL.canParse(argument) && /^https?:/i.test(argument)) return this.protectUrl(argument);
      const value = !argument.startsWith("-");
      return this.protect(argument, flag ?? "value", value && flag !== undefined && isCredentialName(flag));
    });
  }
}

export function separateMcpInputs(snippet: McpServerSnippet) {
  const entry = structuredClone(snippet.entry);
  const values = privateDefaults(entry.inputs);
  const inputs = new PrivateInputs(JSON.stringify(entry), values);

  for (const auth of [entry.auth, entry.oauth]) {
    if (!record(auth)) continue;
    inputs.protectKey(auth, "token");
    inputs.protectKey(auth, "clientSecret");
    inputs.protectKey(auth, "clientId", false);
  }
  const authHeaders = record(entry.auth) ? entry.auth.headers : undefined;
  for (const headers of [entry.headers, authHeaders]) {
    if (!record(headers)) continue;
    for (const key of Object.keys(headers)) inputs.protectKey(headers, key);
  }
  for (const env of [entry.env, entry.environment]) {
    if (!record(env)) continue;
    for (const key of Object.keys(env)) inputs.protectKey(env, key, isCredentialName(key));
  }
  if (typeof entry.url === "string") entry.url = inputs.protectUrl(entry.url);
  if (Array.isArray(entry.args)) entry.args = inputs.protectArguments(entry.args);
  if (Array.isArray(entry.command)) entry.command = inputs.protectArguments(entry.command);
  return { entry, values };
}

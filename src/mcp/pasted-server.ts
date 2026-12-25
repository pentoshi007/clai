import { decodeMcpServerSnippet, type McpServerSnippet } from "./config-file.js";

type Entry = McpServerSnippet["entry"];
type Environment = Readonly<Record<string, string | undefined>>;

export type PastedServer =
  | { readonly ok: true; readonly snippet: McpServerSnippet; readonly named: boolean }
  | { readonly ok: false; readonly error: string };

const LAUNCHERS = new Set(["npx", "bunx", "pnpx", "uvx", "uv", "pipx", "node", "bun", "deno", "python", "python3", "docker", "podman"]);
const GENERIC_HOST_LABELS = new Set(["www", "mcp", "api", "app", "com", "net", "org", "io", "dev", "ai", "co"]);
const SHELL_VARIABLE = /\$\{([A-Za-z_]\w*)(?::-([^}]*))?\}/g;
const ASSIGNMENT = /^([A-Za-z_]\w*)=(.*)$/s;

function isRemoteUrl(text: string): boolean {
  return /^https?:\/\/\S+$/i.test(text) && URL.canParse(text);
}

function shellWords(text: string): string[] {
  const words = text.replace(/\\\r?\n/g, " ").match(/(?:[^\s"']+|"(?:\\.|[^"\\])*"|'[^']*')+/g) ?? [];
  return words.map((word) => word.replace(/"((?:\\.|[^"\\])*)"|'([^']*)'/g, (_match, double?: string, single?: string) =>
    double !== undefined ? double.replace(/\\(["\\$`])/g, "$1") : single ?? ""));
}

function commandWords(text: string): { env: Record<string, string>; words: string[] } | undefined {
  const words = shellWords(text.replace(/^\$\s+/, ""));
  const env: Record<string, string> = {};
  while (words[0] && ASSIGNMENT.test(words[0])) {
    const [, name, value] = ASSIGNMENT.exec(words.shift()!)!;
    env[name!] = value!;
  }
  const command = words[0];
  return command && (LAUNCHERS.has(command) || command.startsWith("/")) ? { env, words } : undefined;
}

export function looksLikePastedServer(text: string): boolean {
  const trimmed = text.trim();
  return /^[{[]/.test(trimmed) || trimmed.includes('"') || isRemoteUrl(trimmed) || commandWords(trimmed) !== undefined;
}

function nameFromHost(url: string): string {
  const labels = new URL(url).hostname.split(".");
  return labels.find((label) => !GENERIC_HOST_LABELS.has(label)) ?? labels[0]!;
}

function nameFromCommand(words: readonly string[]): string {
  const target = words.slice(1).find((word) => !word.startsWith("-") && !["run", "exec", "tool", "dlx"].includes(word)) ?? words[0]!;
  const base = target.replace(/(?<=.)@[^/]*$/, "").split(/[\\/]/).at(-1)!.replace(/\.\w+$/, "");
  const name = base.replace(/^(?:mcp-)?server-|^mcp-|-mcp(?:-server)?$|-server$/g, "").replace(/[^\w-]+/g, "-");
  return name || "server";
}

function remoteEntry(url: string): Entry {
  return new URL(url).pathname.replace(/\/+$/, "").endsWith("/sse") ? { type: "sse", url } : { url };
}

function mapStrings(value: unknown, transform: (text: string) => string): unknown {
  if (typeof value === "string") return transform(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, transform));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, mapStrings(child, transform)]));
}

function adoptShellVariables(entry: Entry, env: Environment): Entry {
  const adopt = (text: string): string => text.replace(SHELL_VARIABLE, (match, name: string, fallback?: string) => {
    if (name === "workspaceFolder") return match;
    return fallback !== undefined && !env[name] ? fallback : `\${env:${name}}`;
  });
  const { inputs, ...rest } = entry;
  return { ...mapStrings(rest, adopt) as Entry, ...(inputs !== undefined ? { inputs } : {}) };
}

export function parsePastedServer(text: string, env: Environment): PastedServer {
  const trimmed = text.trim();
  if (isRemoteUrl(trimmed)) {
    return { ok: true, named: false, snippet: { name: nameFromHost(trimmed), entry: remoteEntry(trimmed) } };
  }
  const launch = /^[{["]/.test(trimmed) ? undefined : commandWords(trimmed);
  if (launch) {
    const [command, ...args] = launch.words;
    const entry = { command, args, ...(Object.keys(launch.env).length ? { env: launch.env } : {}) };
    return { ok: true, named: false, snippet: { name: nameFromCommand(launch.words), entry: adoptShellVariables(entry, env) } };
  }
  const decoded = decodeMcpServerSnippet(trimmed);
  if (!decoded.ok) return decoded;
  const { name, entry } = decoded.snippet;
  return { ok: true, named: true, snippet: { name, entry: adoptShellVariables(entry, env) } };
}

function bridgeEnvironment(entry: Entry): Environment {
  const env = entry.env ?? entry.environment;
  return Object.fromEntries(Object.entries(env && typeof env === "object" ? env : {})
    .filter((pair): pair is [string, string] => typeof pair[1] === "string"));
}

export function directRemoteEntry(entry: Entry): Entry | undefined {
  const words = [...(Array.isArray(entry.command) ? entry.command : [entry.command]), ...(Array.isArray(entry.args) ? entry.args : [])];
  if (!words.every((word): word is string => typeof word === "string")) return undefined;
  const start = words.findIndex((word) => /^mcp-remote(?:@[\w.-]+)?$/.test(word));
  const url = words[start + 1];
  if (start < 0 || !url || !isRemoteUrl(url)) return undefined;
  const env = bridgeEnvironment(entry);
  const headers: Record<string, string> = {};
  const options = words.slice(start + 2);
  let transport: string | undefined;
  while (options.length) {
    const option = options.shift()!;
    if (/^\d+$/.test(option) || option === "--allow-http") continue;
    const value = options.shift();
    if (option === "--transport" && value) {
      transport = value;
      continue;
    }
    const header = option === "--header" && value ? /^([^:\s]+):\s*(.+)$/s.exec(value) : null;
    if (!header) return undefined;
    headers[header[1]!] = header[2]!.replace(/\$\{env:([A-Za-z_]\w*)\}/g, (match, name: string) => env[name] ?? match);
  }
  const remote = transport?.startsWith("sse") ? { type: "sse", url } : transport?.startsWith("http") ? { url } : remoteEntry(url);
  return { ...remote, ...(Object.keys(headers).length ? { headers } : {}) };
}

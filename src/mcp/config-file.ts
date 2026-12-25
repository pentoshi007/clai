import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { safeCwd } from "../os/cwd.js";
import { describeJsoncError, parseJsonc, parseJsoncConfig } from "./jsonc.js";
import { buildInputMap, readInputs } from "./substitution.js";
import { validateServerEntry } from "./validation.js";
import { withMcpStorageLock } from "./storage-lock.js";

const MAX_CONFIG_BYTES = 1024 * 1024;

type JsonObject = Record<string, unknown>;

export class McpConfigError extends Error {
  constructor(message: string, readonly text?: string) {
    super(message);
    this.name = "McpConfigError";
  }
}

export interface McpServerSnippet {
  readonly name: string;
  readonly entry: JsonObject;
}

export type McpSnippetParseResult =
  | { readonly ok: true; readonly snippet: McpServerSnippet }
  | { readonly ok: false; readonly error: string };

export type McpConfigWriteResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly displayPath: string;
      readonly serverName: string;
      readonly replaced: boolean;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly path: string;
      readonly displayPath: string;
    };

function asObject(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

function looksLikeServer(value: unknown): boolean {
  const entry = asObject(value);
  return Boolean(
    entry &&
      (typeof entry.command === "string" ||
        Array.isArray(entry.command) ||
        typeof entry.url === "string" ||
        typeof entry.type === "string"),
  );
}

function candidateEntries(root: JsonObject): Array<readonly [string, unknown]> {
  const nested = asObject(root.mcp);
  const maps = [
    asObject(root.mcpServers),
    asObject(root.servers),
    nested ? asObject(nested.servers) : undefined,
    nested ? asObject(nested.mcpServers) : undefined,
  ];
  const entries: Array<readonly [string, unknown]> = nested
    ? Object.entries(nested).filter(([, value]) => looksLikeServer(value))
    : [];
  for (const map of maps) {
    if (!map) continue;
    entries.push(...Object.entries(map));
  }
  if (entries.length > 0) return entries;
  return Object.entries(root).filter(([, value]) => looksLikeServer(value));
}

type McpWriteOptions = {
  readonly workspaceFolder?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly values?: Readonly<Record<string, string>> | undefined;
};

function singleEntry(root: JsonObject): McpSnippetParseResult {
  if (typeof root.name === "string") {
    const { name, ...entry } = root;
    if (Array.isArray(entry.inputs)) entry.inputs = readInputs(entry);
    return { ok: true, snippet: { name: name.trim(), entry } };
  }
  const candidates = candidateEntries(root);
  if (candidates.length > 1) return { ok: false, error: "add one MCP server at a time" };
  const candidate = candidates[0];
  if (!candidate) return { ok: false, error: 'include one named MCP server, for example {"name":"docs","command":"docs-server"}' };
  const name = candidate[0].trim();
  const entry = asObject(candidate[1]);
  if (!name || !entry) return { ok: false, error: "the MCP server name and definition are required" };
  const inputs = [...readInputs(root.mcp), ...readInputs(root), ...readInputs(entry)];
  return { ok: true, snippet: { name, entry: inputs.length ? { ...entry, inputs } : entry } };
}

const URL_ALIASES = ["serverUrl", "httpUrl"] as const;
const OPAQUE_FIELDS = new Set(["env", "environment", "headers", "auth", "oauth", "inputs"]);

function withUrlAliases(value: unknown): unknown {
  const record = asObject(value);
  if (!record) return value;
  const entry = Object.fromEntries(Object.entries(record)
    .map(([key, child]) => [key, OPAQUE_FIELDS.has(key) ? child : withUrlAliases(child)]));
  const alias = URL_ALIASES.find((key) => typeof entry[key] === "string");
  if (!alias || entry.url !== undefined) return entry;
  const { [alias]: url, ...rest } = entry;
  return { ...rest, url };
}

export function decodeMcpServerSnippet(text: string): McpSnippetParseResult {
  let parsed: unknown;
  try {
    parsed = parseJsonc(text);
  } catch {
    return { ok: false, error: `invalid JSON: ${describeJsoncError(text) ?? "check quotes, commas and brackets"}` };
  }
  const root = asObject(parsed);
  if (!root) return { ok: false, error: "MCP server JSON must be an object" };
  return singleEntry(withUrlAliases(root) as JsonObject);
}

export function parseMcpServerSnippet(text: string, options: McpWriteOptions = {}): McpSnippetParseResult {
  const result = decodeMcpServerSnippet(text);
  if (!result.ok) return result;
  const { name, entry } = result.snippet;
  const validation = validateServerEntry(name, entry, {
    workspaceFolder: resolve(options.workspaceFolder ?? safeCwd()),
    env: options.env ?? process.env,
    inputs: buildInputMap(readInputs(entry)),
    values: options.values,
  });
  return validation.ok ? result : { ok: false, error: validation.errors.join("; ") };
}

function claimServers(root: JsonObject): Map<string, JsonObject> {
  const servers = new Map<string, JsonObject>();
  const nested = asObject(root.mcp);
  const maps = [
    asObject(root.mcpServers),
    asObject(root.servers),
    nested ? asObject(nested.servers) : undefined,
    nested ? asObject(nested.mcpServers) : undefined,
    nested && Object.values(nested).some(looksLikeServer) ? nested : undefined,
  ];
  let claimedMap = false;
  for (const map of maps) {
    if (!map) continue;
    claimedMap = true;
    for (const [name, value] of Object.entries(map)) {
      const entry = asObject(value);
      if (entry && !servers.has(name)) servers.set(name, entry);
    }
  }
  if (!claimedMap) {
    for (const [name, value] of Object.entries(root)) {
      const entry = asObject(value);
      if (entry && looksLikeServer(entry)) servers.set(name, entry);
    }
  }
  return servers;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  const record = asObject(value);
  if (!record) return value;
  return Object.fromEntries(
    Object.keys(record)
      .sort((a, b) => a.localeCompare(b))
      .map((key) => [key, canonicalize(record[key])]),
  );
}

function canonicalRoot(root: JsonObject, servers: Map<string, JsonObject>): JsonObject {
  const out: JsonObject = { ...root };
  delete out.mcpServers;
  delete out.servers;
  const nested = asObject(root.mcp);
  const directNestedServers = Boolean(nested && Object.values(nested).some(looksLikeServer));
  const hasKnownServerMap = Boolean(
    asObject(root.mcpServers) ||
      asObject(root.servers) ||
      (nested && (asObject(nested.servers) || asObject(nested.mcpServers) || directNestedServers)),
  );
  if (!hasKnownServerMap) {
    for (const [key, value] of Object.entries(root)) {
      if (looksLikeServer(value)) delete out[key];
    }
  }
  if (nested) {
    const cleanNested: JsonObject = { ...nested };
    delete cleanNested.mcpServers;
    delete cleanNested.servers;
    if (directNestedServers) {
      for (const [name, value] of Object.entries(cleanNested)) {
        if (looksLikeServer(value)) delete cleanNested[name];
      }
    }
    if (Object.keys(cleanNested).length > 0) out.mcp = cleanNested;
    else delete out.mcp;
  }
  out.servers = Object.fromEntries([...servers.entries()].sort(([a], [b]) => a.localeCompare(b)));
  return canonicalize(out) as JsonObject;
}

export function projectMcpConfigPath(workspaceFolder = safeCwd()): string {
  return join(resolve(workspaceFolder), ".clai", "mcp.json");
}

export function userMcpConfigPath(homeDir?: string): string {
  return join(resolve(homeDir ?? homedir()), ".clai", "mcp.json");
}

export function displayMcpConfigPath(path: string, workspaceFolder = safeCwd()): string {
  const shown = relative(resolve(workspaceFolder), path).replace(/\\/g, "/");
  return shown && !shown.startsWith("..") ? shown : path;
}

async function readConfigText(path: string): Promise<string> {
  const text = await readFile(path, "utf8").catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "{}";
    throw new McpConfigError("could not read existing MCP config: check file permissions");
  });
  if (Buffer.byteLength(text, "utf8") > MAX_CONFIG_BYTES) throw new McpConfigError("existing MCP config is larger than 1 MiB");
  return text;
}

function parseConfigText(text: string): JsonObject {
  let parsed: unknown;
  try {
    parsed = parseJsoncConfig(text);
  } catch {
    const mistake = describeJsoncError(text);
    throw new McpConfigError(`could not read existing MCP config: invalid JSON${mistake ? ` at ${mistake}` : ""}`, text);
  }
  const root = asObject(parsed);
  if (!root) throw new McpConfigError("existing MCP config must contain a JSON object", text);
  return root;
}

async function existingConfig(path: string): Promise<JsonObject> {
  return parseConfigText(await readConfigText(path));
}

export async function findMcpConfigProblem(path: string): Promise<McpConfigError | undefined> {
  try {
    await existingConfig(path);
    return undefined;
  } catch (error) {
    if (error instanceof McpConfigError) return error;
    throw error;
  }
}

export async function repairMcpConfig(path: string, broken: string, text: string): Promise<void> {
  parseConfigText(text);
  await withMcpStorageLock(`config:${path}`, async () => {
    if (await readConfigText(path) !== broken) throw new Error(`${displayMcpConfigPath(path)} changed while you were editing it. Try again.`);
    await writeConfigText(path, text);
  });
}

export async function setAsideMcpConfig(path: string): Promise<string> {
  const backup = `${path}.invalid-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  await withMcpStorageLock(`config:${path}`, () => rename(path, backup));
  return backup;
}

async function replaceConfig(path: string, root: JsonObject, servers: Map<string, JsonObject>): Promise<void> {
  await writeConfigText(path, `${JSON.stringify(canonicalRoot(root, servers), null, 2)}\n`);
}

async function writeConfigText(path: string, body: string): Promise<void> {
  const directory = dirname(path);
  const temporary = join(directory, `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(temporary, body, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

export async function removeMcpServer(path: string, name: string): Promise<void> {
  await withMcpStorageLock(`config:${path}`, async () => {
    const root = await existingConfig(path);
    const servers = claimServers(root);
    if (!servers.delete(name)) throw new Error(`${name} is not in ${displayMcpConfigPath(path)}`);
    await replaceConfig(path, root, servers);
  });
}

async function writeMcpServerTo(path: string, text: string, options: McpWriteOptions): Promise<McpConfigWriteResult> {
  const displayPath = displayMcpConfigPath(path, options.workspaceFolder);
  const parsed = parseMcpServerSnippet(text, options);
  if (!parsed.ok) return { ok: false, error: parsed.error, path, displayPath };
  const root = await existingConfig(path);
  const servers = claimServers(root);
  const replaced = servers.has(parsed.snippet.name);
  servers.set(parsed.snippet.name, parsed.snippet.entry);
  try {
    await replaceConfig(path, root, servers);
    return {
      ok: true,
      path,
      displayPath,
      serverName: parsed.snippet.name,
      replaced,
    };
  } catch (error) {
    return {
      ok: false,
      error: `could not write MCP config: ${error instanceof Error ? error.message : String(error)}`,
      path,
      displayPath,
    };
  }
}

async function withConfigLock(
  path: string,
  workspaceFolder: string | undefined,
  operation: () => Promise<McpConfigWriteResult>,
): Promise<McpConfigWriteResult> {
  try {
    return await withMcpStorageLock(`config:${path}`, operation);
  } catch (error) {
    return {
      ok: false,
      error: `could not update MCP config: ${error instanceof Error ? error.message : String(error)}`,
      path,
      displayPath: displayMcpConfigPath(path, workspaceFolder),
    };
  }
}

export async function writeProjectMcpServer(text: string, options: McpWriteOptions = {}): Promise<McpConfigWriteResult> {
  const workspaceFolder = resolve(options.workspaceFolder ?? safeCwd());
  const path = projectMcpConfigPath(workspaceFolder);
  return withConfigLock(path, workspaceFolder, () => writeMcpServerTo(path, text, { ...options, workspaceFolder }));
}

export async function writeUserMcpServer(
  text: string,
  options: McpWriteOptions & { readonly homeDir?: string | undefined } = {},
): Promise<McpConfigWriteResult> {
  const path = userMcpConfigPath(options.homeDir);
  return withConfigLock(path, options.workspaceFolder, () => writeMcpServerTo(path, text, options));
}

import { readdir } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { getUserHome } from "../../os/user-identity.js";
import { computeConfigSignature } from "../discovery.js";
import type { McpDiscoveryResult, McpServerDefinition, McpStdioConfig } from "../types.js";
import { StreamableHttpTransport } from "../transport-http.js";
import { browserPath, browserServer } from "./browser.js";
import { nativeBinary } from "./native.js";
import { zapDefinition } from "./zap.js";

const builtins = [
  {
    name: "chrome", command: "chrome-devtools-mcp", description: "Chrome DevTools · isolated headless Chrome",
    args: ["--headless", "--isolated", "--no-usage-statistics", "--no-performance-crux"],
  },
  {
    name: "firefox", command: "firefox-mcp", description: "Mozilla Firefox MCP · temporary headless Firefox 153+",
    args: ["--headless", "--start-url", "about:blank"],
  },
  {
    name: "caido", command: "caido-mcp-server", description: "Caido · full local proxy tools · CAIDO_ACCESS_TOKEN or saved login",
    args: ["serve", "--compact"],
  },
];

type Environment = Readonly<Record<string, string | undefined>>;

function stdioDefinition(server: typeof builtins[number], env: Environment): McpServerDefinition {
  const { name, description, command, args } = server;
  const toolSelection = "all" as const;
  const token = name === "caido" ? accessToken(env) : undefined;
  const settings: Record<string, string> = {};
  if (name === "caido") {
    settings.CAIDO_URL = env.CAIDO_URL?.trim() || "http://127.0.0.1:8080";
    if (token) settings.CAIDO_ACCESS_TOKEN = token;
  } else {
    const key = name === "chrome" ? "CLAI_CHROME_PATH" : "CLAI_FIREFOX_PATH";
    settings[key] = env[key] ?? "";
  }
  const config: McpStdioConfig = { transport: "stdio", command, args, env: settings, connectTimeoutMs: 60_000 };
  return {
    name, config, toolSelection, disabled: false, secretValues: token ? [token] : [],
    signature: computeConfigSignature(config, toolSelection),
    source: { kind: "clai-builtin", path: description, rank: Number.MAX_SAFE_INTEGER },
  };
}

export function builtinDefinitions(discovery: McpDiscoveryResult, env: Environment): McpServerDefinition[] {
  const claimed = new Set([...discovery.servers, ...discovery.invalid, ...discovery.shadowed].map(({ name }) => name.toLowerCase()));
  const selection = env.CLAI_MCP_BUILTINS?.trim().toLowerCase();
  const allowed = selection && selection !== "all" ? selection.split(",").map((name) => name.trim()) : undefined;
  const defaults = [...builtins.map((entry) => stdioDefinition(entry, env)), zapDefinition(env)];
  return defaults.filter(({ name }) => !claimed.has(name) && (!allowed || allowed.includes(name)));
}

const inherited = new Set([
  "HOME", "USER", "USERPROFILE", "USERNAME", "LOGNAME", "PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ",
  "SYSTEMROOT", "WINDIR", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "APPDATA", "LOCALAPPDATA",
  "PROGRAMDATA", "COMSPEC", "PATHEXT", "HOMEDRIVE", "HOMEPATH", "TMP", "TMPDIR", "TEMP",
  "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", "XDG_DATA_HOME", "FONTCONFIG_PATH", "SSL_CERT_FILE", "SSL_CERT_DIR",
]);

export function builtinEnvironment(env: Environment): Record<string, string> {
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    const upper = key.toUpperCase();
    if (value !== undefined && inherited.has(upper)) base[upper === "PATH" ? "PATH" : key] = value;
  }
  return base;
}

function accessToken(env: Environment): string | undefined {
  return env.CAIDO_ACCESS_TOKEN?.trim() || env.CAIDO_PAT?.trim();
}

export function localOrigin(key: string, value: string): string {
  const loopback = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?\/?$/i;
  const url = loopback.test(value) && URL.canParse(value) ? new URL(value) : undefined;
  if (!url || url.port === "0") {
    throw new Error(`${key} must be a loopback HTTP(S) origin without credentials, query, fragment or path.`);
  }
  return url.origin;
}

export function zapTransport(definition: McpServerDefinition): StreamableHttpTransport {
  const { config } = definition;
  if (config.transport !== "http" || definition.name !== "zap") throw new Error("Unsupported built-in transport.");
  const url = localOrigin("ZAP_MCP_URL", config.url);
  const key = config.headers.Authorization;
  if (!key || !/^[\x20-\x7e]+$/.test(key)) {
    throw new Error("Set ZAP_MCP_KEY to the security key from ZAP → Options → MCP Integration before launching clai.");
  }
  return new StreamableHttpTransport({ ...config, url, headers: { Authorization: key } });
}

async function caidoServer(config: McpStdioConfig, env: Environment, signal: AbortSignal): Promise<McpStdioConfig> {
  const url = localOrigin("CAIDO_URL", config.env.CAIDO_URL!);
  const token = config.env.CAIDO_ACCESS_TOKEN;
  if (token?.startsWith("caido_")) throw new Error("Caido Cloud tokens cannot sign in to a local instance. Use a local CAIDO_ACCESS_TOKEN instead.");
  if (!token) {
    const home = join(getUserHome(), ".caido-mcp");
    const saved = await readdir(join(home, "tokens")).catch(() => []);
    const legacy: string[] = await readdir(home).catch(() => []);
    if (!saved.length && !legacy.includes("token.json")) {
      throw new Error("Start Caido and set CAIDO_ACCESS_TOKEN in the environment before launching clai, or use an existing local Caido MCP login.");
    }
  }
  const command = await nativeBinary("caido", signal);
  const auth = token ? { CAIDO_ACCESS_TOKEN: token } : {};
  return {
    ...config, command, cwd: dirname(command),
    env: { ...builtinEnvironment(env), ...auth, CAIDO_URL: url, CAIDO_ALLOW_SENSITIVE_HEADERS: "false" },
  };
}

export async function builtinLaunch(name: string, config: McpStdioConfig, env: Environment, signal: AbortSignal): Promise<McpStdioConfig> {
  if (name === "caido") return caidoServer(config, env, signal);
  if (name !== "chrome" && name !== "firefox") throw new Error(`Unknown built-in MCP server: ${name}`);
  const executable = await browserPath(name, { ...env, ...config.env });
  const { command, entry, cwd } = await browserServer(name, signal);
  const base = builtinEnvironment(env);
  if (name === "chrome") {
    return {
      ...config, command, cwd, args: [entry, ...config.args, "--executablePath", executable],
      env: { ...base, CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: "1" },
    };
  }
  const driver = await nativeBinary("geckodriver", signal);
  const path = [dirname(driver), base.PATH].filter(Boolean).join(delimiter);
  return {
    ...config, command, cwd, args: [entry, ...config.args, "--firefox-path", executable],
    env: { ...base, PATH: path, SE_OFFLINE: "true", SE_AVOID_STATS: "true", SE_GECKODRIVER: driver },
  };
}

import { existsSync, lstatSync, readFileSync } from "node:fs";
import { homedir, release } from "node:os";
import { join, posix, win32 } from "node:path";

export function chromeRoot(platform: NodeJS.Platform, home: string, env: NodeJS.ProcessEnv): string {
  if (platform === "darwin") return posix.join(home, "Library/Application Support/Google/Chrome");
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || win32.join(home, "AppData", "Local");
    return win32.join(local, "Google", "Chrome", "User Data");
  }
  const config = env.CHROME_CONFIG_HOME || env.XDG_CONFIG_HOME || posix.join(home, ".config");
  return posix.join(config, "google-chrome");
}

export function hostHints(platform: NodeJS.Platform, kernel: string, env: NodeJS.ProcessEnv): string[] {
  const hints = [];
  if (env.SSH_CONNECTION || env.SSH_TTY) hints.push("SSH");
  if (env.WSL_DISTRO_NAME || /microsoft/i.test(kernel)) hints.push("WSL");
  if (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) hints.push("no desktop display in shell");
  if (env.container || existsSync("/.dockerenv") || existsSync("/run/.containerenv")) hints.push("container");
  return hints;
}

const setup = "In your signed-in Default Chrome (144+), enable chrome://inspect/#remote-debugging and approve Allow when prompted.";
const desktop = "Run the browser step on that desktop, not a cloud server, container or WSL guest. Never expose CDP over the network.";

export function parseEndpoint(marker: string) {
  const match = /^(\d{1,5})\r?\n(\/devtools\/browser(?:\/[a-zA-Z0-9_-]+)?)\r?\n?$/.exec(marker);
  if (!match || Number(match[1]) < 1 || Number(match[1]) > 65535) {
    throw new Error(`Invalid Chrome DevToolsActivePort. ${setup}`);
  }
  const port = String(Number(match[1]));
  return { port, url: `ws://127.0.0.1:${port}${match[2]}` };
}

function readMarker(path: string): string {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 512) throw new Error("Expected a small Chrome DevToolsActivePort file.");
  return readFileSync(path, "utf8");
}

export function localChrome() {
  const root = chromeRoot(process.platform, homedir(), process.env);
  const profile = join(root, "Default");
  const marker = join(root, "DevToolsActivePort");
  if (!existsSync(profile) || !existsSync(marker)) {
    const hints = hostHints(process.platform, release(), process.env);
    const host = [process.platform, ...hints].join(", ");
    throw new Error(`No Default Chrome debugging endpoint (${host}). ${setup} ${desktop}`);
  }
  return { profile, ...parseEndpoint(readMarker(marker)) };
}

const conflicting = /^(?:useragent|proxy|proxybypass|cdp|cdpheaders|provider|autoconnect|profile|state|restore|sessionname|initscripts?|capture|args|extensions?|engine|debug|ignorehttpserrors|config|enable|executablepath)$/i;

function conflictingKeys(keys: string[]): string[] {
  return keys.filter(key => conflicting.test(key.replace(/^AGENT_BROWSER_/i, "").replaceAll("_", "")));
}

function checkConfig(file: string): void {
  if (!existsSync(file)) return;
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`Cannot validate agent-browser configuration: ${file}`);
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error(`Invalid config: ${file}`);
  const keys = conflictingKeys(Object.keys(config));
  if (keys.length) throw new Error(`Review conflicting settings in ${file}: ${keys.join(", ")}.`);
}

export function checkBrowserSettings(): void {
  const overrides = Object.keys(process.env).filter(key => /^AGENT_BROWSER_/i.test(key));
  const keys = conflictingKeys(overrides);
  if (keys.length) throw new Error(`Review conflicting browser variables: ${keys.join(", ")}.`);
  checkConfig(join(homedir(), ".agent-browser", "config.json"));
  checkConfig(join(process.cwd(), "agent-browser.json"));
}

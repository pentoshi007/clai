import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, realpath, stat, writeFile } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import semver from "semver";
import { findNodeWithNpm, resolveReaNode, runReaNode, type ReaNode } from "../../rea/node.js";
import { getUserHome } from "../../os/user-identity.js";
import { cachePath, ensureDirectory, fileDigest } from "./cache.js";
import lock from "./browser-lock.json" with { type: "json" };

const packages = lock.packages;
const chrome = packages["node_modules/chrome-devtools-mcp"];
const firefox = packages["node_modules/@mozilla/firefox-mcp"];
const entries = {
  chrome: join("node_modules", "chrome-devtools-mcp", chrome.bin["chrome-devtools-mcp"]),
  firefox: join("node_modules", "@mozilla", "firefox-mcp", firefox.bin["firefox-mcp"]),
};
const lockText = JSON.stringify(lock);
const revision = createHash("sha256").update(lockText).digest("hex").slice(0, 12);

type Browser = keyof typeof entries;
type Environment = Readonly<Record<string, string | undefined>>;

export function browserCandidates(browser: Browser, platform: NodeJS.Platform, env: Environment): string[] {
  const isChrome = browser === "chrome";
  if (platform === "win32") {
    const folder = isChrome ? "Google\\Chrome\\Application\\chrome.exe" : "Mozilla Firefox\\firefox.exe";
    const roots = [env.ProgramW6432, env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA];
    return roots.filter((root): root is string => !!root).map((root) => `${root}\\${folder}`);
  }
  if (platform === "darwin") {
    const app = isChrome ? "Google Chrome.app/Contents/MacOS/Google Chrome" : "Firefox.app/Contents/MacOS/firefox";
    return [join("/Applications", app), join(getUserHome(), "Applications", app)];
  }
  const dirs = [...(env.PATH ?? "").split(delimiter), "/usr/bin", "/usr/local/bin", "/snap/bin"];
  const names = isChrome ? ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser"] : ["firefox", "firefox-esr"];
  const roots = [...new Set(dirs.filter((dir) => isAbsolute(dir) && !dir.includes("node_modules")))];
  return names.flatMap((name) => roots.map((root) => join(root, name)));
}

async function executable(path: string): Promise<boolean> {
  if (!isAbsolute(path)) return false;
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch { return false; }
}

export async function browserPath(browser: Browser, env: Environment): Promise<string> {
  const key = browser === "chrome" ? "CLAI_CHROME_PATH" : "CLAI_FIREFOX_PATH";
  const custom = env[key]?.trim();
  if (custom) {
    if (await executable(custom)) return custom;
    throw new Error(`${key} must point to an executable browser file using an absolute path.`);
  }
  for (const path of browserCandidates(browser, process.platform, env)) {
    if (await executable(path)) return path;
  }
  const title = browser === "chrome" ? "Google Chrome" : "Firefox 153+";
  throw new Error(`Install ${title} locally or set ${key} to its executable, then reconnect.`);
}

function portablePaths(dir: string): ReaNode {
  if (process.platform === "win32") {
    return { node: join(dir, "node.exe"), npm: join(dir, "npm", "bin", "npm-cli.js") };
  }
  return { node: join(dir, "bin", "node"), npm: join(dir, "lib", "node_modules", "npm", "bin", "npm-cli.js") };
}

async function browserNode(signal: AbortSignal): Promise<ReaNode> {
  const compatible = (version: string) => semver.satisfies(version, chrome.engines.node) && semver.satisfies(version, firefox.engines.node);
  const runtime = await findNodeWithNpm(process.env.CLAI_MCP_NODE, compatible, signal);
  if (runtime) return runtime;
  const root = cachePath(`node-${process.platform}-${process.arch}`);
  await ensureDirectory(root, async (dir) => {
    const { node, npm } = portablePaths(dir);
    if (!await executable(node)) return false;
    const version = await runReaNode(node, ["--version"], { signal, timeout: 5000 }).catch(() => "");
    return compatible(version) && await access(npm).then(() => true, () => false);
  }, async (dir) => {
    await resolveReaNode(dir, { portableRuntime: true, signal });
  }, signal).catch((error: Error) => {
    throw new Error(`Browser MCP needs Node.js with npm. Set CLAI_MCP_NODE or check access to nodejs.org. ${error.message.replaceAll("CLAI_REA_NODE", "CLAI_MCP_NODE")}`);
  });
  return portablePaths(root);
}

async function verifiedEntries(dir: string): Promise<boolean> {
  const [chromeHash, firefoxHash] = await Promise.all([
    fileDigest(join(dir, entries.chrome)), fileDigest(join(dir, entries.firefox)),
  ]);
  return chromeHash === "afc6cafc606292c776e6d3840130ec34b21baac89b730780382c919bfab04525" &&
    firefoxHash === "031f5eef4a72f61e16337cd4c9bca254373dd1d4fdeacde6450a95080099f006";
}

async function installPackages(dir: string, runtime: ReaNode, signal: AbortSignal): Promise<void> {
  const cwd = await realpath(dir);
  const userConfig = join(cwd, "user.npmrc");
  const globalConfig = join(cwd, "global.npmrc");
  await Promise.all([
    writeFile(join(cwd, "package.json"), JSON.stringify({ private: true, ...packages[""] })),
    writeFile(join(cwd, "package-lock.json"), lockText),
    writeFile(userConfig, ""), writeFile(globalConfig, ""),
  ]);
  await runReaNode(runtime.node, [
    runtime.npm, "ci", "--ignore-scripts", "--no-bin-links", "--no-audit", "--no-fund", "--engine-strict",
    "--no-update-notifier", "--loglevel=error", "--color=false", "--registry=https://registry.npmjs.org",
    `--cache=${cachePath("npm-cache")}`, `--userconfig=${userConfig}`, `--globalconfig=${globalConfig}`,
    "--fetch-retries=2", "--fetch-timeout=45000",
  ], { cwd, signal, timeout: 180_000 });
}

export async function browserServer(browser: Browser, signal: AbortSignal) {
  const runtime = await browserNode(signal);
  const root = cachePath(`browser-${revision}`);
  await ensureDirectory(root, verifiedEntries, (dir) => installPackages(dir, runtime, signal), signal);
  return { command: runtime.node, entry: join(root, entries[browser]), cwd: root };
}

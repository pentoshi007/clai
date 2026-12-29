import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { gte, valid } from "semver";
import { findExecutableSync } from "../os/command.js";
import { currentCode } from "./authenticator.js";
import { checkBrowserSettings, localChrome } from "./chrome.js";

const batchArgs = ["--pin-tab", "batch", "--json", "--omit-command", "--bail"];
const profileReady = `Boolean(document.getElementById('profile_path')?.textContent.trim())`;
const profileProbe = `document.getElementById('command_line')?.textContent.includes('--headless') === false ? document.getElementById('profile_path').textContent.trim() : null`;

function browserCommand() {
  checkBrowserSettings();
  const exe = findExecutableSync("agent-browser") ?? findExecutableSync(join(homedir(), ".local", "bin", "agent-browser"));
  if (!exe) throw new Error("agent-browser missing. Follow the bundled agent-browser setup instructions.");
  const result = spawnSync(exe, ["--version"], { encoding: "utf8", timeout: 5000, windowsHide: true });
  const version = result.stdout?.match(/^agent-browser (\d+\.\d+\.\d+)\s*$/)?.[1];
  if (!version || !valid(version) || !gte(version, "0.45.1")) {
    throw new Error("Require agent-browser 0.45.1+ with strict --pin-tab and batch support.");
  }
  return { exe, version };
}

function run(exe: string, session: string, args: string[], commands?: string[][]) {
  const bypass = [process.env.NO_PROXY, process.env.no_proxy, "127.0.0.1,localhost,::1"].filter(Boolean).join(",");
  return spawnSync(exe, ["--session", session, ...args], {
    encoding: "utf8", input: commands && JSON.stringify(commands), windowsHide: true, timeout: 35000,
    env: { ...process.env, NO_PROXY: bypass, no_proxy: bypass },
  });
}

function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function batch(exe: string, session: string, endpoint: string, commands: string[][]): Record<string, unknown>[] {
  const response = run(exe, session, ["--cdp", endpoint, ...batchArgs], commands);
  const rows = json(response.stdout);
  if (response.status !== 0 || !Array.isArray(rows) || rows.length !== commands.length) return [];
  const results: Record<string, unknown>[] = [];
  for (const row of rows) {
    if (!record(row) || row.success !== true) return [];
    results.push(record(row.result) ? row.result : {});
  }
  return results;
}

export function browserDoctor(): void {
  const { version } = browserCommand();
  console.log(`agent-browser ${version}, ${process.platform}/${process.arch}`);
  const proxies = Object.keys(process.env).filter(key => /^(?:https?|all|no)_proxy$/i.test(key));
  console.log(`Proxy variables: ${proxies.join(", ") || "none"}. UTC: ${new Date().toISOString()}`);
  localChrome();
  console.log("Default Chrome endpoint published. Run clai browser attach to verify the live profile.");
}

export function attachChrome(usePort: boolean): void {
  const { exe } = browserCommand();
  const chrome = localChrome();
  const session = `clai-${randomBytes(6).toString("hex")}`;
  const endpoint = usePort ? chrome.port : chrome.url;
  console.error("Requesting access to running Chrome. Approve Allow only for this request.");
  const [start, , profile, end] = batch(exe, session, endpoint, [
    ["open", "chrome://version/"], ["wait", "--fn", profileReady], ["eval", profileProbe], ["open", "about:blank"],
  ]);
  const pinned = start?.url === "chrome://version/" && start.targetId && start.targetId === end?.targetId;
  if (!pinned) {
    run(exe, session, ["close"]);
    throw new Error("Cannot verify a pinned tab. Check Chrome approval, the endpoint and agent-browser policies. No site opened.");
  }
  const path = profile?.result;
  if (typeof path !== "string" || !isAbsolute(path) || relative(chrome.profile, path) !== "") {
    run(exe, session, ["close"]);
    throw new Error("Not the expected headed Chrome Default profile. No site opened.");
  }
  console.log(`Verified Chrome Default. Pinned agent-browser session: ${session}`);
}

function checkAttachment(exe: string, session: string, endpoint: string): void {
  const attached = run(exe, session, ["get", "cdp-url", "--json"]);
  const info = json(attached.stdout);
  if (attached.status !== 0 || !record(info) || info.success !== true || !record(info.data) || info.data.cdpUrl !== endpoint) {
    throw new Error("No matching live Chrome attachment. Do not reuse a stale session.");
  }
}

export function fillAuthenticator(session: string, host: string, ref: string): void {
  if (!/^clai-[a-f0-9]{12}$/.test(session) || !/^@e[1-9]\d*$/.test(ref)) throw new Error("Expected an attached session and input @ref.");
  const { exe } = browserCommand();
  const chrome = localChrome();
  checkAttachment(exe, session, chrome.url);
  const [page] = batch(exe, session, chrome.url, [["get", "url"]]);
  const url = page?.url;
  if (typeof url !== "string" || !url.startsWith(`https://${host}/`)) throw new Error("Authenticator origin mismatch.");
  const code = currentCode(host, Date.now());
  const guard = `if (window.top !== window || location.origin !== 'https://${host}') throw Error('Origin changed')`;
  const sent = batch(exe, session, chrome.url, [["eval", guard], ["fill", ref, code]]);
  if (!sent.length) throw new Error("Authenticator fill unconfirmed. Check the page before retrying.");
  console.log("Authenticator field filled. Verify the sign-in result before continuing.");
}

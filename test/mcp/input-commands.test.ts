import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toastRows } from "../../src/classic/chrome/toast-rows.js";
import { PanelController } from "../../src/classic/panels/panel-controller.js";
import { plainText } from "../../src/classic/render/ansi-text.js";
import { createInkTheme } from "../../src/classic/render/ink-theme.js";
import { McpManager, type McpTransportFactory } from "../../src/mcp/manager.js";
import { McpRuntime } from "../../src/mcp/runtime.js";
import type { McpServerConfig } from "../../src/mcp/types.js";
import { createCompositionRoot, type AppServices } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { attachCommandHandlers } from "../../src/ui-core/commands/command-handlers.js";

const key = "fixture-only-key-3123";
const opened = new Map<string, McpServerConfig>();
let workspace: string;
let home: string;
let config: string;
let app: AppServices;

const transportFactory: McpTransportFactory = ({ name, config }) => {
  opened.set(name, config);
  return {
    kind: config.transport,
    async start() {}, async close() {}, async notify() {}, setProtocolVersion() {}, sessionId: () => undefined,
    async request({ method, id }) {
      const result = method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {} } : { tools: [{ name: "info" }] };
      return { jsonrpc: "2.0", id, result };
    },
  };
};

function build(env: Record<string, string> = {}, real = false) {
  const manager = new McpManager({
    discovery: { homeDir: home, workspaceFolder: workspace, env },
    transportFactory: real ? undefined : transportFactory,
  });
  const services = createCompositionRoot({
    mcp: new McpRuntime({ manager }), noHistory: true,
    persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
    capabilities: detectCapabilities({ env: {}, stdoutIsTTY: true, stdinIsTTY: true, columns: 110, rows: 35 }),
  });
  attachCommandHandlers(services);
  return services;
}

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "clai-mcp-ui-"));
  home = join(workspace, "home");
  config = join(workspace, ".clai", "mcp.json");
  mkdirSync(join(workspace, ".clai"));
  app = build();
});

afterEach(async () => {
  await app.mcp.closeAll();
  app.dispose();
  vi.unstubAllGlobals();
  opened.clear();
  rmSync(workspace, { recursive: true, force: true });
});

function command(args: string) {
  return app.commands.dispatch({ name: "mcp", args });
}

async function field(title: string, answer: string | undefined, visible = false) {
  await vi.waitFor(() => {
    const overlay = app.overlay.getState();
    if (overlay.kind !== "secret") throw new Error(`Expected ${title}, got ${overlay.kind}.`);
    expect(overlay.request.title).toContain(title);
    expect(overlay.request.reveal === true).toBe(visible);
    expect(JSON.stringify(overlay.request)).not.toContain(key);
  });
  app.overlay.answerSecret(answer);
}

async function choose(label: string) {
  await vi.waitFor(() => {
    const overlay = app.overlay.getState();
    if (overlay.kind !== "question") throw new Error("Expected choice");
    expect(overlay.request.questions[0]?.options.map((item) => item.label)).toContain(label);
  });
  app.overlay.answerQuestions([{ selected: [label] }]);
}

it("Classic submits a masked ZAP key to the loopback server and reloads it on demand", async () => {
  const received: string[] = [];
  const server = createServer(async (request, response) => {
    if (request.method !== "POST") return response.writeHead(405).end();
    received.push(`${request.url} ${request.headers.authorization}`);
    let text = "";
    for await (const chunk of request) text += chunk;
    const { method, id } = JSON.parse(text);
    if (!id) return response.writeHead(202).end();
    const result = method === "initialize" ? { protocolVersion: "2024-11-05", capabilities: {} } : { tools: [{ name: "zap_info" }] };
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected loopback address");
  const url = `http://127.0.0.1:${address.port}`;
  app.dispose();
  app = build({ ZAP_MCP_URL: url }, true);
  const panel = new PanelController({ overlay: app.overlay, clipboard: app.ports.clipboard, plan: () => undefined,
    columns: () => 110, rows: () => 35, onToast() {}, onEditPrompt() {}, onHidePlan() {} });
  try {
    const pending = command("zap");
    await vi.waitFor(() => expect(panel.getSnapshot().secret.buffer.reveal()).toBe(url), { timeout: 5_000 });
    panel.handleKey("enter", "");
    await vi.waitFor(() => expect(app.overlay.getState()).toMatchObject({ kind: "secret", request: { title: "ZAP · MCP security key" } }), { timeout: 5_000 });
    panel.handlePaste(key);
    expect(panel.getSnapshot().secret.buffer.masked()).toBe("•".repeat(key.length));
    panel.handleKey("enter", "");
    await pending;
    expect(app.mcp.toolNames()).toEqual(["mcp.zap.zap_info"]);
    expect(JSON.stringify([app.mcp.getState(), app.toast.getToasts()])).not.toContain(key);
    expect(existsSync(config)).toBe(false);
    await app.mcp.closeAll();
    app.dispose();
    app = build({}, true);
    await app.mcp.ensureReady();
    expect(app.mcp.getState().snapshot.available?.some((item) => item.name === "zap")).toBe(true);
    await command("zap");
    expect(received.length).toBeGreaterThanOrEqual(6);
    expect(new Set(received)).toEqual(new Set([`/ ${key}`]));
    await command("clear zap");
    expect(app.mcp.inputs.vault.get("builtin:zap")).toEqual({});
    expect(app.mcp.toolNames()).toEqual([]);
  } finally {
    panel.dispose();
    server.closeAllConnections();
    server.close();
  }
}, 20_000);

it("rejects non-loopback endpoints before requesting the key and preserves the previous setup on cancellation", async () => {
  let pending = command("setup zap");
  await field("URL", "https://example.org", true);
  await pending;
  expect(app.toast.getToasts().at(-1)?.message).toContain("loopback");
  expect(opened.size).toBe(0);
  pending = command("add zap");
  await field("URL", "https://localhost:8282", true);
  await field("security key", key);
  await pending;
  pending = command("setup zap");
  await field("URL", "https://localhost:9000", true);
  await field("security key", undefined);
  await pending;
  expect(opened.get("zap")).toMatchObject({ url: "https://localhost:8282", headers: { Authorization: key } });
  expect(app.mcp.inputs.vault.get("builtin:zap").ZAP_MCP_URL).toBe("https://localhost:8282");
});

it("sets a local Caido token and browser paths without copying secrets across built-ins", async () => {
  const pending = command("setup caido");
  await field("URL", "http://localhost:8181", true);
  await vi.waitFor(() => expect(app.overlay.getState().kind).not.toBe("none"), { timeout: 5_000 });
  if (app.overlay.getState().kind === "question") await choose("Local token");
  await field("access token", key);
  await pending;
  expect(opened.get("caido")).toMatchObject({ env: { CAIDO_ACCESS_TOKEN: key, CAIDO_URL: "http://localhost:8181" } });
  for (const name of ["chrome", "firefox"]) {
    const setup = command(`setup ${name}`);
    await field("executable", process.execPath, true);
    await setup;
    expect(opened.get(name)).toMatchObject({ env: { [`CLAI_${name.toUpperCase()}_PATH`]: process.execPath } });
    expect(JSON.stringify(opened.get(name))).not.toContain(key);
  }
}, 20_000);

it("collects optional and required catalog inputs and writes only references to the user file", async () => {
  const pending = command("add context7");
  await choose("Enter value");
  await field("CONTEXT7_API_KEY", key);
  await pending;
  expect(opened.get("context7")).toMatchObject({ auth: { kind: "bearer", token: key } });
  const slack = command("add slack");
  await field("SLACK_BOT_TOKEN", key);
  await field("SLACK_TEAM_ID", "T123", true);
  await slack;
  expect(opened.get("slack")).toMatchObject({ env: { SLACK_TEAM_ID: "T123", SLACK_BOT_TOKEN: key } });
  const saved = readFileSync(join(home, ".clai", "mcp.json"), "utf8");
  expect(saved).toContain("${env:CONTEXT7_API_KEY}");
  expect(saved).not.toContain(key);
  expect(existsSync(config)).toBe(false);
});

it("prompts for unresolved values on a discovered config and keeps the source file intact", async () => {
  const file = join(workspace, ".mcp.json");
  const original = JSON.stringify({ inputs: [{ id: "region", type: "pickString", options: ["eu", "us"] }],
    servers: { svc: { command: "service", args: ["${input:region}"], env: { KEY: "${env:API_KEY}" } } } });
  writeFileSync(file, original);
  const pending = command("setup svc");
  await choose("eu");
  await field("API_KEY", key);
  await pending;
  expect(opened.get("svc")).toMatchObject({ args: ["eu"], env: { KEY: key } });
  expect(readFileSync(file, "utf8")).toBe(original);
  expect(JSON.stringify(app.mcp.getState())).not.toContain(key);
});

it("accepts masked custom header sets in the guided flow, rotates them, and cancels atomically", async () => {
  const pending = command("add guided");
  await choose("Legacy SSE");
  await field("server name", "custom", true);
  await field("endpoint", "https://service.example/mcp", true);
  await choose("Custom headers");
  await field("header names", "X-Key, X-Org", true);
  await field("X-Key", key);
  await field("X-Org", "one");
  await pending;
  expect(opened.get("custom")).toMatchObject({ transport: "sse", auth: { kind: "header", headers: { "X-Key": key, "X-Org": "one" } } });
  expect(readFileSync(config, "utf8")).not.toContain(key);
  const rotate = command("setup custom");
  await field("X-Key", "updated-key");
  await field("X-Org", "two");
  await rotate;
  expect(opened.get("custom")).toMatchObject({ auth: { headers: { "X-Key": "updated-key", "X-Org": "two" } } });
  const before = readFileSync(config, "utf8");
  const cancel = command('add {"name":"other","command":"demo","args":["${input:user}","${input:pass}"]}');
  await field("user", "user");
  await field("pass", undefined);
  await cancel;
  expect(readFileSync(config, "utf8")).toBe(before);
  expect(opened.has("other")).toBe(false);
});

it("accepts a private auth override without rewriting existing URL-only definitions", async () => {
  const original = JSON.stringify({ servers: { remote: { url: "https://example.test/mcp" } } });
  writeFileSync(config, original);
  await command("");
  app.overlay.selectPicker("__mcp_setup__");
  const picker = app.overlay.getState();
  if (picker.kind !== "picker") throw new Error("Expected setup picker");
  app.overlay.selectPicker(picker.request.options.find((item) => item.label === "remote")!.value);
  await choose("Raw Authorization");
  await field("Raw Authorization", key);
  await vi.waitFor(() => expect(app.mcp.toolNames()).toEqual(["mcp.remote.info"]), { timeout: 5_000 });
  expect(opened.get("remote")).toMatchObject({ headers: { authorization: key }, auth: { kind: "none" } });
  expect(readFileSync(config, "utf8")).toBe(original);
}, 10_000);

it("separates literal credentials from imported JSON and accepts OAuth inputs", async () => {
  const login = vi.spyOn(app.mcp, "agentLogin").mockResolvedValue({ ok: false, output: "sign-in cancelled", exitCode: 1 });
  const pending = command(`add {"name":"workspace","url":"https://workspace.test/mcp","headers":{"X-Api-Key":"${key}"},"auth":{"kind":"oauth","clientId":"id","clientSecret":"\${input:secret}"}}`);
  await field("secret", "client-secret");
  await pending;
  expect(login).toHaveBeenCalledExactlyOnceWith("workspace");
  expect(opened.get("workspace")).toMatchObject({ auth: { clientSecret: "client-secret" }, headers: { "X-Api-Key": key } });
  const text = readFileSync(config, "utf8");
  expect(text).not.toContain(key);
  expect(text).not.toContain("client-secret");
});

it("keeps nested password defaults private while prompting for a visible companion field", async () => {
  const mcp = {
    inputs: [{ id: "token", password: true, default: key }, { id: "workspace", password: false }],
    local: { command: "service", env: { KEY: "${input:token}", WORKSPACE: "${input:workspace}" } },
  };
  const pending = command(`add ${JSON.stringify({ mcp })}`);
  await field("workspace", "team", true);
  await pending;
  expect(opened.get("local")).toMatchObject({ env: { KEY: key, WORKSPACE: "team" } });
  const text = readFileSync(config, "utf8");
  expect(text).toContain("${input:token}");
  expect(text).not.toContain(key);
  expect(text).not.toContain("team");
});

it("offers setup on direct reconnect and can replace a saved ZAP key", async () => {
  const connect = command("reconnect zap");
  await field("URL", "https://localhost:8282", true);
  await field("security key", key);
  await connect;
  expect(opened.get("zap")).toMatchObject({ headers: { Authorization: key } });
  const rotate = command("setup zap");
  await field("URL", "https://localhost:8282", true);
  await field("security key", "rotated-fixture-key");
  await rotate;
  expect(opened.get("zap")).toMatchObject({ headers: { Authorization: "rotated-fixture-key" } });
});

function zapWarning() {
  const toasts = app.toast.getToasts();
  const message = toasts.at(-1)?.message;
  if (!message) throw new Error("Expected a ZAP error toast");
  const zap = app.mcp.getState().snapshot.statuses.find((status) => status.name === "zap");
  expect(zap?.status).toBe("error");
  expect(message).toBe(zap?.detail);
  expect(message).not.toContain(key);
  const ink = createInkTheme({ themeHint: "dark", colorMode: "none", unicode: true });
  const rows = toastRows({ ink, toasts, columns: 80, allocatedRows: 2 });
  expect(rows.map(plainText).join(" ").replace(/\s+/g, " ")).toContain(message);
  return message;
}

it("explains untrusted ZAP certificates during setup without switching protocols or asking for a new key", async () => {
  const cause = Object.assign(new Error(key), { code: "SELF_SIGNED_CERT_IN_CHAIN" });
  const request = vi.fn().mockRejectedValue(new TypeError("fetch failed", { cause }));
  vi.stubGlobal("fetch", request);
  app.dispose();
  app = build({}, true);
  const pending = command("setup zap");
  await field("URL", "https://localhost:9471", true);
  await field("security key", key);
  await pending;
  const message = zapWarning();
  expect(message).toContain("NODE_EXTRA_CA_CERTS");
  expect(message).toContain("Secure Only");
  expect(message).toContain("/mcp setup zap");
  expect(message).toContain("http://127.0.0.1:9471");
  expect(message).not.toMatch(/reconnect|security key/i);
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0]?.[0]).toBe("https://localhost:9471");
});

it.each([
  ["http", 401, /MCP Integration.*Security Key|Security Key.*MCP Integration/i],
  ["http", 403, /Secure Only.*https:\/\/localhost:9400/],
  ["https", 403, /MCP Integration/],
  ["http", 404, /proxy port/i],
  ["https", 503, /Output.*\/mcp reconnect zap/],
] as const)("gives a specific ZAP reconnect action for %s status %i", async (scheme, status, expected) => {
  vi.stubGlobal("fetch", async () => new Response(key, { status }));
  app.dispose();
  app = build({ ZAP_MCP_URL: `${scheme}://localhost:9400`, ZAP_MCP_KEY: key }, true);
  await command("reconnect zap");
  const message = zapWarning();
  expect(message).toContain(String(status));
  expect(message).toMatch(expected);
  if (scheme === "https") expect(message).not.toContain("Secure Only");
  if (status !== 503) expect(message).toContain("/mcp setup zap");
});

it.each([
  ["ECONNREFUSED", /refused.*Enable MCP Server/i],
  ["ConnectionRefused", /refused.*Enable MCP Server/i],
  ["ECONNRESET", /Cannot reach ZAP on port 8282.*\/mcp setup zap/],
  ["ETIMEDOUT", /timed out.*reconnect/i],
  ["CERT_HAS_EXPIRED", /expired.*certificate/i],
  ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", /NODE_EXTRA_CA_CERTS/],
  ["ERR_TLS_CERT_ALTNAME_INVALID", /hostname.*\/mcp setup zap/i],
])("explains %s when starting ZAP", async (code, expected) => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(Object.assign(new Error(key), { code })));
  app.dispose();
  app = build({ ZAP_MCP_KEY: key }, true);
  await command("zap");
  expect(zapWarning()).toMatch(expected);
});

it("keeps an available built-in available after /mcp clear and reports actionable messages for session, title and ambiguous names", async () => {
  await app.mcp.inputs.vault.save("builtin:zap", { ZAP_MCP_URL: "https://localhost:8282", ZAP_MCP_KEY: key });
  await app.mcp.refresh();
  await command("clear zap");
  expect(app.mcp.inputs.vault.get("builtin:zap")).toEqual({});
  expect(app.mcp.getState().snapshot.available?.find((entry) => entry.name === "zap")?.status).toBe("available");

  await app.mcp.registerSessionServer({
    name: "burp-dast",
    config: { transport: "http", url: "https://dast.example.com/mcp/v1", headers: {}, auth: { kind: "bearer", token: key } },
    disabled: false,
    toolSelection: "all",
    source: { kind: "clai-session", path: "https://dast.example.com/mcp/v1", rank: 0 },
    signature: "session-burp",
    secretValues: [key],
  });
  await command('clear "Burp Suite DAST"');
  expect(app.toast.getToasts().at(-1)?.message).toContain("Session-only server burp-dast");

  mkdirSync(join(home, ".clai"), { recursive: true });
  writeFileSync(config, JSON.stringify({ servers: { "sequential-thinking": { command: "seq" }, gmail: { url: "https://gmail.example/mcp", auth: { kind: "bearer", token: "${env:MISSING_KEY}" } } } }));
  writeFileSync(join(home, ".clai", "mcp.json"), JSON.stringify({ servers: { gmail: { url: "https://gmail.example/mcp" } } }));
  await app.mcp.refresh({ force: true });

  await command('clear "Sequential Thinking"');
  const seqToast = app.toast.getToasts().at(-1)?.message ?? "";
  expect(seqToast).not.toMatch(/^usage:/i);
  expect(seqToast).toContain("sequential-thinking");

  await command("clear gmail");
  const ambToast = app.toast.getToasts().at(-1)?.message ?? "";
  expect(ambToast).not.toMatch(/^usage:/i);
  expect(ambToast).toContain("multiple MCP servers match");
  expect(ambToast).toContain(".clai/mcp.json");
});

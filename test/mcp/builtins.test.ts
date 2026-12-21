import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { McpRuntime } from "../../src/mcp/runtime.js";
import { serverChoices } from "../../src/mcp/format.js";
import type { McpTransport } from "../../src/mcp/transport.js";
import type { McpServerDefinition } from "../../src/mcp/types.js";

let root: string;
let configPath: string;
let runtime: McpRuntime;
let launches: McpServerDefinition[];
let closed: string[];
let env: Record<string, string>;
let fail: boolean;

const tools = [
  { name: "caido_list_projects", annotations: { readOnlyHint: true } },
  { name: "caido_list_scopes", annotations: { readOnlyHint: true, destructiveHint: true } },
  { name: "caido_list_findings" },
  { name: "other", annotations: { readOnlyHint: true } },
];

function transport(definition: McpServerDefinition): McpTransport {
  launches.push(definition);
  if (fail) throw new Error("Missing dependency");
  return {
    kind: "stdio",
    async start() {},
    async notify() {},
    async close() { closed.push(definition.name); },
    sessionId: () => undefined,
    setProtocolVersion() {},
    async request({ id, method }) {
      if (method === "initialize") return { jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18", capabilities: {} } };
      if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools } };
      const isError = definition.name === "firefox";
      const text = isError ? "Process unexpectedly closed" : "Result: fixture-local-token";
      return { jsonrpc: "2.0", id, result: { isError, content: [{ type: "text", text }] } };
    },
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "clai builtin "));
  configPath = join(root, ".clai", "mcp.json");
  launches = [];
  closed = [];
  fail = false;
  env = { XDG_CONFIG_HOME: root, CAIDO_ACCESS_TOKEN: "fixture-local-token" };
  const discovery = { workspaceFolder: root, homeDir: root, env };
  runtime = new McpRuntime({ managerOptions: { discovery, transportFactory: transport } });
});

afterEach(async () => {
  await runtime.closeAll();
  rmSync(root, { recursive: true, force: true });
});

function save(servers: Record<string, object>): string {
  mkdirSync(join(root, ".clai"), { recursive: true });
  const text = JSON.stringify({ servers });
  writeFileSync(configPath, text);
  return text;
}

it("lists defaults on a fresh install without writing, launching, or selecting them", async () => {
  const state = await runtime.ensureReady();
  expect(state.selection.mode).toBe("off");
  expect(state.snapshot.statuses).toHaveLength(0);
  expect([...runtime.serverNames(true)]).toEqual(["chrome", "firefox", "caido", "zap"]);
  expect([...runtime.serverNames()]).toEqual([]);
  expect((await runtime.agentList()).output.match(/chrome: available/g)).toHaveLength(1);
  expect((await runtime.agentTools("firefox")).output).toContain("mcp.enable");
  expect((await runtime.agentTools("caido", { askMode: true })).output).toContain("/mcp caido");
  expect((await runtime.agentAdd({ name: "Chrome" })).output).toContain("No config written");
  await runtime.agentEnable("all");
  await runtime.refresh({ force: true });
  await runtime.prepareMentions("@mcp:chrome", "ask");
  await runtime.prepareMentions("@mcp:firefox", "plan");
  expect(runtime.toolNames()).toEqual([]);
  expect(launches).toEqual([]);
  expect(readdirSync(root)).toEqual([]);
});

it("respects disabled, invalid, differently cased, and aliased project entries on upgrade", async () => {
  const original = save({
    Chrome: { command: "custom", disabled: true }, firefox: { invalid: true },
    docs: { command: "existing" }, caido: { command: "existing" }, zap: { command: "my-zap" },
  });
  const { snapshot } = await runtime.ensureReady();
  expect(snapshot.available).toEqual([]);
  expect(snapshot.invalid.map((entry) => entry.name)).toContain("firefox");
  expect(snapshot.shadowed.map((entry) => entry.name)).toContain("caido");
  expect(snapshot.statuses).toContainEqual(expect.objectContaining({ status: "disabled", name: "Chrome" }));
  expect(launches.map((entry) => entry.name).sort()).toEqual(["docs", "zap"]);
  expect(readFileSync(configPath, "utf8")).toBe(original);
});

it("keeps explicit servers, including session servers, when restricting or disabling defaults", async () => {
  env.CLAI_MCP_BUILTINS = " Chrome , Zap ";
  save({ docs: { command: "existing" } });
  await runtime.ensureReady();
  expect([...runtime.serverNames(true)]).toEqual(["docs", "chrome", "zap"]);
  const descriptor = { ...launches[0]!, name: "chrome", source: { kind: "clai-session", rank: 0, path: "session" } } as const;
  await runtime.registerSessionServer(descriptor);
  expect(runtime.getState().snapshot.available?.map((entry) => entry.name)).toEqual(["zap"]);
  env.CLAI_MCP_BUILTINS = "off";
  const { snapshot } = await runtime.refresh();
  expect(serverChoices(snapshot).map(({ name }) => name)).toEqual(["chrome", "docs"]);
  expect(launches.every(({ source }) => source.kind !== "clai-builtin")).toBe(true);
});

it("starts each mentioned browser once and does not restart stopped servers implicitly", async () => {
  const text = "@mcp:chrome, @mcp:firefox and @mcp:chrome.";
  await Promise.all([runtime.prepareMentions(text), runtime.prepareMentions(text)]);
  expect(launches.map(({ name }) => name)).toEqual(["chrome", "firefox"]);
  expect(runtime.commitMentionSelection(text).selection).toEqual({ mode: "servers", serverNames: ["chrome", "firefox"] });
  expect((await runtime.callTool("mcp.firefox.other", {})).output).toContain("CLAI_FIREFOX_PATH");
  await runtime.stopServer("chrome");
  await runtime.prepareMentions(text);
  expect(closed).toEqual(["chrome"]);
  expect((await runtime.agentEnable("chrome")).output).toContain("/mcp start chrome");
  expect(launches).toHaveLength(2);
  expect((await runtime.agentConnect("chrome")).ok).toBe(true);
  expect(launches).toHaveLength(3);
});

it("adopts a newly enabled server in a running turn, exposing the full Caido catalog", async () => {
  await runtime.ensureReady();
  const lease = runtime.beginTurn();
  try {
    expect((await runtime.agentEnable("caido")).ok).toBe(true);
    const launched = launches[0];
    expect(launched?.toolSelection).toBe("all");
    const args = launched?.config.transport === "stdio" ? launched.config.args : [];
    expect(args).toContain("serve");
    expect(args).not.toContain("--read-only");
    expect(args).not.toContain("--toolsets");
    expect(runtime.toolNames()).toEqual([
      "mcp.caido.caido_list_findings", "mcp.caido.caido_list_projects",
      "mcp.caido.caido_list_scopes", "mcp.caido.other",
    ]);
    expect(runtime.toolNames({ askMode: true })).not.toContain("mcp.caido.caido_list_findings");
    const report = await runtime.callTool("mcp.caido.caido_list_scopes", {});
    expect(report.ok).toBe(true);
    expect(report.output).toBe("Result: ***");
    expect(JSON.stringify(runtime.getState())).not.toContain("fixture-local-token");
  } finally {
    lease.release();
  }
  env.CAIDO_ACCESS_TOKEN = "replacement-token";
  await runtime.refresh();
  expect(closed).toEqual(["caido"]);
  expect(launches.at(-1)?.secretValues).toEqual(["replacement-token"]);
});

it("validates multi-selection first and recovers from setup failure, abort, and config changes", async () => {
  expect((await runtime.agentEnable(["chrome", "unknown"])).ok).toBe(false);
  expect((await runtime.agentEnable("chrome", AbortSignal.abort())).ok).toBe(false);
  expect(launches).toHaveLength(0);
  fail = true;
  expect((await runtime.agentEnable("chrome")).output).toContain("Missing dependency");
  expect(runtime.getState().selection.mode).toBe("off");
  await runtime.refresh();
  expect(launches).toHaveLength(1);
  fail = false;
  expect((await runtime.agentConnect("chrome")).ok).toBe(true);
  save({ chrome: { command: "override" } });
  await runtime.refresh();
  expect(closed).toEqual(["chrome"]);
  expect(launches.at(-1)?.source.kind).toBe("clai-project");
  save({});
  await runtime.refresh();
  expect(closed).toEqual(["chrome", "chrome"]);
  expect(launches).toHaveLength(3);
  expect(runtime.getState().snapshot.available?.some(({ name }) => name === "chrome")).toBe(true);
});

it("does not transfer a named selection or turn lease from a built-in to a project replacement", async () => {
  expect((await runtime.agentEnable("chrome")).ok).toBe(true);
  const lease = runtime.beginTurn();
  try {
    expect(runtime.toolNames()).toContain("mcp.chrome.other");
    save({ chrome: { command: "custom" } });
    const state = await runtime.refresh();
    expect(state.selection.mode).toBe("off");
    expect(runtime.toolNames()).toEqual([]);
    expect((await runtime.callTool("mcp.chrome.other", {})).ok).toBe(false);
  } finally {
    lease.release();
  }
  expect(runtime.applyMentionSelection("").selection.mode).toBe("off");
  expect((await runtime.agentEnable("chrome")).ok).toBe(true);
  save({});
  expect((await runtime.refresh()).selection.mode).toBe("off");
  expect(runtime.toolNames()).toEqual([]);
});

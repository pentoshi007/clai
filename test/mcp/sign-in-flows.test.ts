import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { McpRuntime } from "../../src/mcp/runtime.js";
import { createCompositionRoot, type AppServices } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { attachCommandHandlers } from "../../src/ui-core/commands/command-handlers.js";

const WAIT = { timeout: 10_000 };
vi.setConfig({ testTimeout: 30_000 });

type SignInStyle = "registers" | "own-client" | "token-only";

let home: string;
let config: string;
let app: AppServices;
let host: string;
let style: SignInStyle;
let signIns: URL[];
let sequence = 0;

const fakeFetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.pathname === "/mcp") {
    const { id, method } = JSON.parse(String(init.body));
    if (new Headers(init.headers).get("authorization") !== "Bearer good") return new Response("sign in", { status: 401 });
    if (id === undefined) return new Response(null, { status: 202 });
    const result = method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {} } : { tools: [
      { name: "find", description: "Finds things.\nSecond line", annotations: { readOnlyHint: true }, inputSchema: { type: "object", required: ["query"], properties: { query: { type: "string", description: "What to find" } } } },
      { name: "erase", description: "Erases things", annotations: { destructiveHint: true } },
    ] };
    return Response.json({ jsonrpc: "2.0", id, result });
  }
  if (style !== "token-only" && url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
    return Response.json({ resource: `https://${host}/mcp`, authorization_servers: [`https://${host}`] });
  }
  if (style !== "token-only" && url.pathname === "/.well-known/oauth-authorization-server") {
    return Response.json({
      issuer: `https://${host}`, authorization_endpoint: `https://${host}/authorize`, token_endpoint: `https://${host}/token`,
      ...(style === "registers" ? { registration_endpoint: `https://${host}/register` } : {}),
    });
  }
  if (url.pathname === "/register") return Response.json({ client_id: "registered" });
  if (url.pathname === "/token") return Response.json({ access_token: "good", token_type: "Bearer", expires_in: 3600 });
  return new Response("", { status: 404 });
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "clai-mcp-sign-in-"));
  config = join(home, ".clai", "mcp.json");
  host = `service-${++sequence}.test`;
  style = "registers";
  signIns = [];
  vi.stubGlobal("fetch", fakeFetch);
  app = createCompositionRoot({
    noHistory: true,
    mcp: new McpRuntime({
      managerOptions: { discovery: { homeDir: join(home, "user"), workspaceFolder: home, env: { CLAI_MCP_BUILTINS: "off" } } },
      readCallbackUrl: async ({ url, redirectUri }) => {
        const authorization = new URL(url);
        signIns.push(authorization);
        return `${redirectUri}?code=ok&state=${authorization.searchParams.get("state")}`;
      },
    }),
    persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
    capabilities: detectCapabilities({ env: {}, stdoutIsTTY: true, stdinIsTTY: true, columns: 110, rows: 35 }),
  });
  attachCommandHandlers(app);
});

afterEach(async () => {
  await app.mcp.closeAll();
  app.dispose();
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true });
});

const run = (args: string) => app.commands.dispatch({ name: "mcp", args });

async function choose(label: string): Promise<void> {
  await vi.waitFor(() => {
    const state = app.overlay.getState();
    if (state.kind !== "question") throw new Error(`Expected ${label}, got ${state.kind}`);
    expect(state.request.questions[0]!.options.map((option) => option.label)).toContain(label);
  }, WAIT);
  app.overlay.answerQuestions([{ selected: [label] }]);
}

async function enter(title: string, value: string): Promise<void> {
  await vi.waitFor(() => expect(app.overlay.getState()).toMatchObject({ kind: "secret", request: { title: expect.stringContaining(title) } }), WAIT);
  app.overlay.answerSecret(value);
}

function picker() {
  const state = app.overlay.getState();
  if (state.kind !== "picker") throw new Error(`Expected a picker, got ${state.kind}`);
  return state.request;
}

const connected = () => vi.waitFor(() => expect(app.mcp.getState().snapshot.statuses[0]).toMatchObject({ name: "docs", status: "ready", toolCount: 2 }), WAIT);

it("signs in right after a URL is pasted when the service registers apps itself", async () => {
  const added = run(`add https://${host}/mcp`);
  await enter("server name", "docs");
  await added;
  await connected();
  expect(signIns).toHaveLength(1);
  expect(signIns[0]!.searchParams.get("client_id")).toBe("registered");
});

it("asks for an OAuth client when the service has no automatic registration", async () => {
  style = "own-client";
  const added = run(`add {"docs":{"url":"https://${host}/mcp"}}`);
  await choose("Yes");
  await choose("Any local port");
  await choose("Enter scopes");
  await enter("OAuth scopes", "read, write");
  await enter("oauth-client-id", "my-client");
  await enter("oauth-client-secret", "my-secret");
  await added;
  await connected();
  expect(signIns.at(-1)!.searchParams.get("client_id")).toBe("my-client");
  expect(signIns.at(-1)!.searchParams.get("scope")).toBe("read write");
  expect(readFileSync(config, "utf8")).not.toMatch(/my-client|my-secret/);
});

it("offers a token when the service has no browser sign-in, and lets a rejected one be replaced", async () => {
  style = "token-only";
  const added = run(`add {"docs":{"url":"https://${host}/mcp"}}`);
  await choose("Bearer token");
  await enter("token", "wrong");
  await choose("Bearer token");
  await enter("token", "good");
  await added;
  await connected();
  expect(readFileSync(config, "utf8")).not.toContain("good");
});

it("prompts for placeholder keys in pasted JSON", async () => {
  const added = run(`add {"mcpServers":{"docs":{"serverUrl":"https://${host}/mcp","headers":{"Authorization":"Bearer YOUR_API_KEY"}}}}`);
  await enter("Authorization", "good");
  await added;
  await connected();
  expect(signIns).toHaveLength(0);
});

it("replaces the mcp-remote bridge with a direct connection", async () => {
  const added = run(`add {"docs":{"command":"npx","args":["-y","mcp-remote","https://${host}/mcp"]}}`);
  await choose("Connect directly");
  await added;
  await connected();
  expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({ servers: { docs: { url: `https://${host}/mcp` } } });
});

it("changes authentication for a server defined elsewhere without touching that file", async () => {
  style = "token-only";
  const foreign = join(home, ".mcp.json");
  const original = JSON.stringify({ mcpServers: { docs: { url: `https://${host}/mcp` } } });
  writeFileSync(foreign, original);
  await run("manage docs");
  expect(existsSync(config)).toBe(false);
  expect(picker().options.map((option) => option.value)).not.toContain("remove");
  app.overlay.selectPicker("auth");
  await choose("Custom headers");
  await enter("HTTP header names", "Authorization");
  await enter("Authorization", "Bearer good");
  await connected();
  expect(readFileSync(foreign, "utf8")).toBe(original);
  expect(app.mcp.getState().snapshot.statuses[0]!.source.path).toBe(config);
});

it("groups the picker, manages a server from its row, browses tools and removes it", async () => {
  await run(`add {"docs":{"url":"https://${host}/mcp"}}`);
  await connected();
  await run("");
  const groups = [...new Set(picker().options.map((option) => option.group))];
  expect(groups).toEqual(["Tools in this chat", "Connected", "Add a server", "Popular servers"]);
  app.overlay.actOnPickerRow("docs");
  expect(picker().title).toBe("docs · ready");
  expect(new Set(picker().options.map((option) => option.value)).size).toBe(picker().options.length);
  app.overlay.selectPicker("tools");
  await vi.waitFor(() => expect(picker().title).toBe("docs · 2 tools"), WAIT);
  expect(picker().options.map(({ label, group }) => [label, group])).toEqual([
    ["find", "Read only"], ["erase", "Destructive · asks first"],
  ]);
  app.overlay.selectPicker("mcp.docs.find");
  const details = app.overlay.getState();
  expect(details.kind === "pager" && details.body).toContain("- query (string, required): What to find");
  app.overlay.close();
  app.overlay.close();

  await run("manage docs");
  app.overlay.selectPicker("remove");
  await choose("Remove");
  await vi.waitFor(() => expect(app.mcp.getState().snapshot.statuses).toEqual([]), WAIT);
  expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({ servers: {} });
});

it("lets an incomplete server be finished from the picker", async () => {
  writeFileSync(join(home, ".mcp.json"), JSON.stringify({ mcpServers: { docs: { url: `https://${host}/mcp`, auth: { kind: "bearer", token: "${env:DOCS_TOKEN}" } } } }));
  await run("");
  const row = picker().options.find((option) => option.label === "finish setup · docs");
  expect(row).toMatchObject({ group: "Needs attention" });
  app.overlay.selectPicker(row!.value);
  await vi.waitFor(() => expect(picker().title).toBe("docs · needs attention"), WAIT);
  app.overlay.selectPicker("setup");
  await enter("DOCS_TOKEN", "good");
  await connected();
});

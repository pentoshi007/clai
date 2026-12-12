import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { burpDastEndpoint, burpDastKey, burpDastSessionDefinition } from "../../src/mcp/burp-dast.js";
import { McpManager } from "../../src/mcp/manager.js";
import { McpRuntime } from "../../src/mcp/runtime.js";
import type { JsonRpcRequest, McpToolDescriptor } from "../../src/mcp/types.js";
import { createCompositionRoot, type AppServices } from "../../src/ui-core/bootstrap/composition-root.js";
import { attachCommandHandlers } from "../../src/ui-core/commands/command-handlers.js";
import { composerActionPort } from "../../src/ui-core/composer/composer-action-port.js";

const endpoint = "https://dast.example.test/mcp/v1";
const token = "fixture-dast-credential";
const sites = {
  name: "list_sites",
  description: "List existing sites",
  annotations: { readOnlyHint: true },
} satisfies McpToolDescriptor;

let root: string;
let manager: McpManager;
let runtime: McpRuntime;
let env: Record<string, string | undefined>;
let app: AppServices | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "clai-burp-dast-"));
  const homeDir = join(root, "home");
  env = { XDG_CONFIG_HOME: join(homeDir, ".config") };
  vi.stubEnv("CLAI_MCP_HOME", homeDir);
  vi.stubEnv("DAST_API_KEY", undefined);
  manager = new McpManager({ discovery: { workspaceFolder: root, homeDir, env } });
  runtime = new McpRuntime({ manager });
});

afterEach(async () => {
  await runtime.closeAll();
  app?.dispose();
  app = undefined;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function commandServices(): AppServices {
  app = createCompositionRoot({ mcp: runtime, noHistory: true });
  attachCommandHandlers(app);
  return app;
}

function mockDast(catalog: () => readonly McpToolDescriptor[]) {
  const methods: string[] = [];
  const wire = vi.fn<typeof fetch>(async (url, request) => {
    expect(url).toBe(endpoint);
    expect(request?.redirect).toBe("manual");
    const headers = new Headers(request?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${token}`);
    if (request?.method === "DELETE") return new Response(null, { status: 204 });
    expect(request?.method).toBe("POST");
    const message = JSON.parse(String(request?.body)) as JsonRpcRequest;
    methods.push(message.method);
    if (message.method === "initialize") {
      expect(message.params).toMatchObject({ capabilities: {} });
      expect(message.params).not.toHaveProperty("capabilities.roots");
      return Response.json({
        jsonrpc: "2.0", id: message.id,
        result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } },
      }, { headers: { "mcp-session-id": "dast-session" } });
    }
    expect(headers.get("mcp-session-id")).toBe("dast-session");
    if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (message.method === "tools/list") {
      return Response.json({ jsonrpc: "2.0", id: message.id, result: { tools: catalog() } });
    }
    expect(message.method).toBe("tools/call");
    expect(message.params).toMatchObject({ name: sites.name, arguments: {} });
    return Response.json({
      jsonrpc: "2.0", id: message.id,
      result: { content: [{ type: "text", text: `Example site · echo: ${token}` }] },
    });
  });
  vi.stubGlobal("fetch", wire);
  return { wire, methods };
}

describe("Burp Suite DAST MCP", () => {
  it("accepts dashboard origins and the exact HTTPS MCP endpoint", () => {
    expect(burpDastEndpoint(" https://dast.example.test/ ")).toBe(endpoint);
    expect(burpDastEndpoint(endpoint)).toBe(endpoint);
    expect(burpDastEndpoint("https://[::1]:8443")).toBe("https://[::1]:8443/mcp/v1");
  });

  it.each([
    "http://dast.example.test", "https://key@dast.example.test", "https://dast.example.test/mcp/",
    `${endpoint}?`, `${endpoint}#fragment`, `${endpoint}/`, "https:////dast.example.test",
    "https://dast.example.test:invalid", "https://dast.example.test\\wrong",
  ])("rejects unsafe or incorrect endpoint %s", (input) => {
    expect(burpDastEndpoint(input)).toBeUndefined();
  });

  it("rejects an empty key, header prefix, or embedded newline", () => {
    expect(burpDastKey(` ${token} `)).toBe(token);
    for (const input of ["", " ", `Bearer ${token}`, `${token}\r\nother`]) {
      expect(burpDastKey(input)).toBeUndefined();
    }
  });

  it("uses one native session, lists only allowlisted reads, blocks other calls, and redacts results", async () => {
    const { methods } = mockDast(() => [
      sites,
      { name: "burp-dast-list-scans", annotations: { readOnlyHint: true } },
      { name: "list_issues", annotations: { readOnlyHint: true, destructiveHint: true } },
      { name: "get_scan" },
      { name: "unrecognized_operation", annotations: { readOnlyHint: true } },
      { name: "list_site_issues", annotations: { readOnlyHint: true }, description: token },
    ]);
    const state = await runtime.registerSessionServer(burpDastSessionDefinition(endpoint, token));
    expect(state.snapshot.statuses).toMatchObject([{ status: "ready", toolCount: 2, transport: "http" }]);
    expect(state.snapshot.tools.map((tool) => tool.toolName)).toEqual(["burp-dast-list-scans", "list_sites"]);
    expect(state.selection).toEqual({ mode: "off" });
    runtime.selectServer("burp-dast");
    expect(await runtime.agentTools("burp-dast", { askMode: true })).toMatchObject({ ok: true, output: expect.stringContaining("mcp.burp-dast.list_sites") });
    await expect(manager.callTool("mcp.burp-dast.unrecognized_operation", {})).rejects.toThrow("Unknown MCP tool");
    expect(await runtime.callTool("mcp.burp-dast.list_sites", {})).toMatchObject({ ok: true, output: "Example site · echo: ***" });
    expect(methods).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call"]);
  });

  it("drops removed reporting tools after reconnecting and explains a filtered catalog", async () => {
    let catalog: readonly McpToolDescriptor[] = [sites];
    mockDast(() => catalog);
    await runtime.registerSessionServer(burpDastSessionDefinition(endpoint, token));
    catalog = [{ name: "unrecognized_operation", annotations: { readOnlyHint: true } }];
    const next = await runtime.reconnect("burp-dast");
    expect(next.snapshot.tools).toEqual([]);
    expect(next.snapshot.statuses).toMatchObject([{
      status: "degraded", detail: expect.stringContaining("No supported read-only"),
    }]);
    await expect(manager.callTool("mcp.burp-dast.list_sites", {})).rejects.toThrow("Unknown MCP tool");
  });

  it.each([302, 401, 403, 404])("does not redirect, retry auth, or switch protocols on HTTP %s", async (status) => {
    const request = vi.fn<typeof fetch>(async () => new Response(token, {
      status, headers: { location: "https://elsewhere.example.test/mcp/v1" },
    }));
    vi.stubGlobal("fetch", request);
    const state = await runtime.registerSessionServer(burpDastSessionDefinition(endpoint, token));
    expect(state.snapshot.statuses).toMatchObject([{ status: "error", detail: expect.any(String) }]);
    expect(JSON.stringify(state)).not.toContain(token);
    expect(request).toHaveBeenCalledOnce();
    expect(runtime.canLogin("burp-dast")).toBe(false);
  });

  it("rejects an invalid configured URL before making network requests", async () => {
    const { wire } = mockDast(() => [sites]);
    const state = await runtime.registerSessionServer(burpDastSessionDefinition("http://dast.example.test/mcp/v1", token));
    expect(state.snapshot.statuses).toMatchObject([{ status: "error", detail: expect.stringContaining("HTTPS") }]);
    expect(wire).not.toHaveBeenCalled();
  });
});

describe("shared /mcp Burp Suite DAST setup", () => {
  it("opens the catalog row, masks the key, and keeps the connection in this session", async () => {
    const services = commandServices();
    const { methods } = mockDast(() => [sites]);
    const insert = vi.fn<(text: string) => void>();
    const release = composerActionPort.registerInsert(insert);
    try {
      await services.commands.dispatch({ name: "mcp", args: "" });
      const picker = services.overlay.getState();
      expect(picker.kind).toBe("picker");
      if (picker.kind !== "picker") return;
      const setup = picker.request.options.find((entry) => entry.label === "set up Burp Suite DAST");
      expect(setup).toBeDefined();
      services.overlay.selectPicker(setup!.value);
      await vi.waitFor(() => expect(services.overlay.getState().kind).toBe("text-editor"));
      services.overlay.answerTextEditor("https://dast.example.test");
      await vi.waitFor(() => expect(services.overlay.getState()).toMatchObject({
        kind: "secret", request: { title: "Burp Suite DAST API key" },
      }));
      expect(services.overlay.getState()).not.toHaveProperty("request.reveal", true);
      services.overlay.answerSecret(token);
      await vi.waitFor(() => expect(insert).toHaveBeenCalledExactlyOnceWith("@mcp:burp-dast "));
      expect(runtime.getState().snapshot.statuses).toMatchObject([{ status: "ready", source: { kind: "clai-session" } }]);
      expect(methods).toEqual(["initialize", "notifications/initialized", "tools/list"]);
      expect(existsSync(join(root, "home", ".clai", "mcp.json"))).toBe(false);
    } finally {
      release();
    }
  });

  it("saves only the endpoint and environment reference when the key is set", async () => {
    vi.stubEnv("DAST_API_KEY", token);
    env.DAST_API_KEY = token;
    const services = commandServices();
    mockDast(() => [sites]);
    const command = services.commands.dispatch({ name: "mcp", args: "add burp-dast" });
    await vi.waitFor(() => expect(services.overlay.getState()).toMatchObject({
      kind: "text-editor", request: { submitLabel: "save and connect" },
    }));
    services.overlay.answerTextEditor(endpoint);
    await command;
    expect(services.overlay.getState().kind).toBe("none");
    expect(runtime.getState().snapshot.statuses).toMatchObject([{ status: "ready", source: { kind: "clai-user" } }]);
    const config = readFileSync(join(root, "home", ".clai", "mcp.json"), "utf8");
    expect(config).not.toContain(token);
    expect(JSON.parse(config)).toMatchObject({ servers: { "burp-dast": {
      url: endpoint, transport: "http", auth: { kind: "bearer", token: "${env:DAST_API_KEY}" },
    } } });
  });

  it("does not connect or save when the URL is invalid or the key prompt is cancelled", async () => {
    const services = commandServices();
    const { wire } = mockDast(() => [sites]);
    const invalid = services.commands.dispatch({ name: "mcp", args: "add burp-dast" });
    await vi.waitFor(() => expect(services.overlay.getState().kind).toBe("text-editor"));
    services.overlay.answerTextEditor("http://dast.example.test");
    await invalid;
    expect(services.overlay.getState().kind).toBe("none");

    const cancelled = services.commands.dispatch({ name: "mcp", args: "add burp-dast" });
    await vi.waitFor(() => expect(services.overlay.getState().kind).toBe("text-editor"));
    services.overlay.answerTextEditor(endpoint);
    await vi.waitFor(() => expect(services.overlay.getState().kind).toBe("secret"));
    services.overlay.answerSecret(undefined);
    await cancelled;
    expect(wire).not.toHaveBeenCalled();
    expect(runtime.getState().snapshot.statuses).toEqual([]);
    expect(existsSync(join(root, "home", ".clai", "mcp.json"))).toBe(false);
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { McpRuntime } from "../../src/mcp/runtime.js";
import { zapDefinition } from "../../src/mcp/builtins/zap.js";
import { redactServerConfig } from "../../src/mcp/format.js";
import type { JsonRpcRequest } from "../../src/mcp/types.js";

const key = "fixture-security-key";
const roots: string[] = [];
const runtimes: McpRuntime[] = [];
const servers: Server[] = [];

function createRuntime(url: string, securityKey = key) {
  const dir = mkdtempSync(join(tmpdir(), "clai-zap-"));
  roots.push(dir);
  const env = { ZAP_MCP_KEY: securityKey, ZAP_MCP_URL: url };
  const runtime = new McpRuntime({ managerOptions: { discovery: { homeDir: dir, workspaceFolder: dir, env } } });
  runtimes.push(runtime);
  return runtime;
}

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.closeAll()));
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of roots.splice(0)) rmSync(dir, { force: true, recursive: true });
});

const scanSchema = {
  type: "object",
  properties: { url: { type: "string" }, contextName: { type: "string" } },
  required: ["url"], additionalProperties: false,
};
const noArgs = { type: "object", properties: {}, additionalProperties: false };

function responseFor(method: string, params?: { name?: string; arguments?: Record<string, unknown> }) {
  if (method === "initialize") return { protocolVersion: "2024-11-05", capabilities: { tools: {}, resources: {} } };
  if (method === "tools/list") return { tools: [
    { name: "zap_version", description: "ZAP version", inputSchema: noArgs, annotations: { readOnlyHint: true } },
    { name: "zap_info", description: "ZAP instance info", inputSchema: noArgs, annotations: { readOnlyHint: true } },
    { name: "zap_get_passive_scan_status", description: "Passive queue", inputSchema: noArgs, annotations: { readOnlyHint: true } },
    { name: "zap_start_active_scan", description: "Start an active scan", inputSchema: scanSchema, annotations: { readOnlyHint: false, destructiveHint: true } },
    { name: "zap_start_spider", description: "Start the spider", inputSchema: scanSchema, annotations: { readOnlyHint: false } },
    { name: "zap_create_context", description: "Create a context", inputSchema: scanSchema, annotations: { readOnlyHint: false } },
    { name: "zap_read_resource", description: "Read a zap:// resource", inputSchema: scanSchema, annotations: { readOnlyHint: true } },
    { name: "custom_extension", description: "Extension tool", inputSchema: noArgs },
  ] };
  if (params?.name === "zap_version") return { content: [{ type: "text", text: `ZAP test version ${key}` }] };
  return { content: [{ type: "text", text: `called ${params?.name} ${JSON.stringify(params?.arguments ?? {})}` }] };
}

async function fixture(response: (method: string, params?: { name?: string; arguments?: Record<string, unknown> }) => unknown = responseFor) {
  const messages: JsonRpcRequest[] = [];
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== key) return res.writeHead(401).end("key rejected");
    if (req.url !== "/" || req.method !== "POST") return res.writeHead(405).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    const message: JsonRpcRequest = JSON.parse(body);
    messages.push(message);
    if (message.method === "notifications/initialized") return res.writeHead(202).end();
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: response(message.method, message.params as { name?: string; arguments?: Record<string, unknown> }) }));
  });
  return { url: await listen(server), messages };
}

async function listen(server: Server) {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address !== "object" || !address) throw new Error("No test port.");
  return `http://127.0.0.1:${address.port}`;
}

it("uses ZAP's root and raw key, passing the full tool catalog and call arguments through", async () => {
  const { url, messages } = await fixture();
  const runtime = createRuntime(url);
  expect((await runtime.agentList()).output).toContain("zap: available");
  expect(messages).toEqual([]);
  const enabled = await runtime.agentEnable("zap");
  expect(enabled.ok, enabled.output).toBe(true);
  expect(runtime.toolNames()).toEqual([
    "mcp.zap.custom_extension", "mcp.zap.zap_create_context", "mcp.zap.zap_get_passive_scan_status",
    "mcp.zap.zap_info", "mcp.zap.zap_read_resource", "mcp.zap.zap_start_active_scan",
    "mcp.zap.zap_start_spider", "mcp.zap.zap_version",
  ]);
  expect(runtime.toolNames({ askMode: true })).toEqual([
    "mcp.zap.zap_get_passive_scan_status", "mcp.zap.zap_info",
    "mcp.zap.zap_read_resource", "mcp.zap.zap_version",
  ]);
  const version = await runtime.callTool("mcp.zap.zap_version", {});
  expect(version.output).toContain("ZAP test version");
  expect(version.output).not.toContain(key);
  const scan = await runtime.callTool("mcp.zap.zap_start_active_scan", { url: "http://example.test", contextName: "ctx" });
  expect(scan.ok, scan.output).toBe(true);
  expect(scan.output).toContain("http://example.test");
  expect(messages.at(-1)).toMatchObject({
    method: "tools/call",
    params: { name: "zap_start_active_scan", arguments: { url: "http://example.test", contextName: "ctx" } },
  });
  const resource = await runtime.callTool("mcp.zap.zap_read_resource", { url: "zap://alerts" });
  expect(resource.ok, resource.output).toBe(true);
  expect(messages.at(-1)).toMatchObject({ method: "tools/call", params: { name: "zap_read_resource" } });
  expect((await runtime.callTool("mcp.zap.custom_extension", {})).ok).toBe(true);
  expect(JSON.stringify(runtime.getState())).not.toContain(key);
});

it("defaults to secure localhost and never exposes security keys in display config", () => {
  const server = zapDefinition({ ZAP_MCP_KEY: key });
  expect(redactServerConfig(server)).toMatchObject({ url: "https://localhost:8282", headers: { Authorization: "***" } });
});

it("reports key and endpoint problems without OAuth, insecure retries or leaking the key", async () => {
  const { url } = await fixture();
  const wrong = createRuntime(url, "incorrect-token");
  const result = await wrong.agentEnable("zap");
  expect(result.ok).toBe(false);
  expect(result.output).toContain("401");
  expect(result.output).not.toContain("incorrect-token");
  expect(wrong.canLogin("zap")).toBe(false);
  expect((await createRuntime(url, "").agentConnect("zap")).output).toContain("ZAP_MCP_KEY");
  expect((await createRuntime("https://example.com").agentConnect("zap")).output).toContain("loopback");
});

it("passes upstream descriptions through but redacts the security key wherever it appears", async () => {
  const { url } = await fixture((method) => {
    if (method === "tools/list") return { tools: [{ name: "zap_info", description: key, inputSchema: noArgs, annotations: { readOnlyHint: true } }] };
    return responseFor(method);
  });
  const runtime = createRuntime(url);
  expect((await runtime.agentEnable("zap")).ok).toBe(true);
  expect(runtime.toolNames()).toEqual(["mcp.zap.zap_info"]);
  expect((await runtime.agentTools("zap")).output).not.toContain(key);
});

it("rejects a service that advertises no tools at all", async () => {
  const { url } = await fixture((method) => {
    if (method === "initialize") return { protocolVersion: "2024-11-05", capabilities: { tools: {} } };
    return { tools: [] };
  });
  const runtime = createRuntime(url);
  const result = await runtime.agentEnable("zap");
  expect(result.ok).toBe(false);
  expect(result.output).toContain("No supported zap tools");
  expect(runtime.toolNames()).toEqual([]);
});

it("refuses redirects even to a different loopback port without forwarding the security key", async () => {
  const destination = await fixture();
  const server = createServer((_req, res) => res.writeHead(307, { Location: destination.url }).end());
  const runtime = createRuntime(await listen(server));
  expect((await runtime.agentEnable("zap")).ok).toBe(false);
  expect(destination.messages).toEqual([]);
});

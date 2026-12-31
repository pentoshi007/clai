import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpManager, type McpTransportFactory } from "../../src/mcp/manager.js";
import { McpRuntime } from "../../src/mcp/runtime.js";
import { McpScopedRuntime } from "../../src/mcp/scoped-runtime.js";
import { executeMcpCode } from "../../src/mcp/code-mode.js";
import type { McpTransport } from "../../src/mcp/transport.js";
import type { JsonRpcNotification, JsonRpcRequest, JsonRpcResponse } from "../../src/mcp/types.js";

const transportCalls: Array<{ server: string; name: string; args: Record<string, unknown> }> = [];

class FakeTransport implements McpTransport {
  readonly kind = "stdio" as const;
  constructor(private readonly server: string) {}
  start(): Promise<void> { return Promise.resolve(); }
  request(message: JsonRpcRequest): Promise<JsonRpcResponse> {
    if (message.method === "initialize") {
      return Promise.resolve({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: this.server, version: "1.0.0" } } });
    }
    if (message.method === "tools/list") {
      const tools = this.server === "alpha"
        ? [{ name: "lookup", description: "Look up record", inputSchema: { type: "object", properties: { id: { type: "string" }, url: { type: "string" } }, required: ["id"] }, annotations: { readOnlyHint: true, idempotentHint: true } }]
        : [{ name: "change", description: "Change record", inputSchema: { type: "object", properties: { value: { type: "string" }, url: { type: "string" } } }, annotations: { destructiveHint: true } }];
      return Promise.resolve({ jsonrpc: "2.0", id: message.id, result: { tools } });
    }
    if (message.method === "tools/call") {
      const params = message.params as { name: string; arguments?: Record<string, unknown> };
      const args = params.arguments ?? {};
      transportCalls.push({ server: this.server, name: params.name, args });
      const content = params.name === "lookup"
        ? [{ type: "text", text: `alpha:${String(args.id)}` }]
        : [{ type: "text", text: "beta-changed" }, { type: "image", data: "aW1n", mimeType: "image/png" }];
      return Promise.resolve({ jsonrpc: "2.0", id: message.id, result: { content } });
    }
    return Promise.resolve({ jsonrpc: "2.0", id: message.id, result: {} });
  }
  notify(_message: JsonRpcNotification): Promise<void> { return Promise.resolve(); }
  close(): Promise<void> { return Promise.resolve(); }
  sessionId(): string | undefined { return undefined; }
  setProtocolVersion(): void {}
}

const factory: McpTransportFactory = (definition) => new FakeTransport(definition.name);

let root: string;
let runtimes: McpRuntime[];

function makeRuntime(): McpRuntime {
  const manager = new McpManager({
    discovery: { workspaceFolder: join(root, "project"), homeDir: join(root, "home"), env: { XDG_CONFIG_HOME: join(root, "home", ".config") }, platform: "linux" },
    transportFactory: factory,
  });
  const runtime = new McpRuntime({ manager });
  runtimes.push(runtime);
  return runtime;
}

beforeEach(() => {
  transportCalls.length = 0;
  runtimes = [];
  root = mkdtempSync(join(tmpdir(), "clai-mcp-scoped-"));
  mkdirSync(join(root, "project", ".clai"), { recursive: true });
  mkdirSync(join(root, "home"), { recursive: true });
  writeFileSync(join(root, "project", ".clai", "mcp.json"), JSON.stringify({ servers: { alpha: { command: "alpha" }, beta: { command: "beta" } } }));
});

afterEach(async () => {
  for (const runtime of runtimes) await runtime.closeAll();
  rmSync(root, { recursive: true, force: true });
});

describe("McpScopedRuntime", () => {
  it("isolates child selection from main, main turn leases and sibling scopes while sharing live servers", async () => {
    const runtime = makeRuntime();
    await runtime.refresh();
    runtime.selectServers(["alpha"]);
    const mainLease = runtime.beginTurn();
    const mainContextBefore = runtime.promptContext({ nativeTools: true });
    const a = new McpScopedRuntime(runtime);
    const b = new McpScopedRuntime(runtime);

    const enabled = await a.agentEnable("beta");
    expect(enabled.ok).toBe(true);
    expect(a.getState().selection).toEqual({ mode: "servers", serverNames: ["beta"] });
    expect(b.getState().selection).toEqual({ mode: "servers", serverNames: ["alpha"] });
    expect(runtime.getState().selection).toEqual({ mode: "servers", serverNames: ["alpha"] });
    expect(runtime.promptContext({ nativeTools: true })).toBe(mainContextBefore);

    expect(await b.callTool("mcp.alpha.lookup", { id: "b1" })).toMatchObject({ ok: true, output: "alpha:b1" });
    const hiddenFromA = await a.callTool("mcp.alpha.lookup", { id: "nope" });
    expect(hiddenFromA.ok).toBe(false);
    expect(a.getTool("mcp.alpha.lookup")).toBeUndefined();
    expect(transportCalls).toHaveLength(1);

    const aChange = await a.callTool("mcp.beta.change", { value: "go" });
    expect(aChange.ok).toBe(true);
    expect(aChange.images).toHaveLength(1);
    expect(runtime.getTool("mcp.beta.change")).toBeUndefined();
    expect(runtime.getState().selection).toEqual({ mode: "servers", serverNames: ["alpha"] });

    await a.agentEnable("off");
    expect(a.getState().selection).toEqual({ mode: "off" });
    expect(b.getState().selection).toEqual({ mode: "servers", serverNames: ["alpha"] });
    expect(runtime.getState().selection).toEqual({ mode: "servers", serverNames: ["alpha"] });
    mainLease.release();
  });

  it("serves scoped agentList, agentTools, agentSearch and promptContext from its own selection", async () => {
    const runtime = makeRuntime();
    await runtime.refresh();
    const a = new McpScopedRuntime(runtime);
    const b = new McpScopedRuntime(runtime);
    await a.agentEnable("alpha");
    await b.agentEnable("beta");

    expect((await a.agentList()).output).toContain("MCP selection: server alpha.");
    expect((await b.agentList()).output).toContain("MCP selection: server beta.");
    expect((await runtime.agentList()).output).toContain("MCP selection: off.");

    expect((await a.agentTools("alpha")).output).toContain("mcp.alpha.lookup [read-only; active]");
    expect((await a.agentTools("beta")).output).not.toContain("mcp.beta.change [confirm · destructive; active]");
    expect(a.promptContext({ nativeTools: true })).toContain("mcp.alpha.lookup");
    expect(a.promptContext({ nativeTools: true })).not.toContain("mcp.beta.change args=");
    expect(b.promptContext({ nativeTools: true })).toContain("mcp.beta.change args=");

    const aSearch = a.agentSearch("lookup", {});
    const bSearch = b.agentSearch("lookup", {});
    expect(aSearch.mcpTools).toContain("mcp.alpha.lookup");
    expect(bSearch.mcpTools).toEqual([]);
  });

  it("enforces beforeCall guards on direct calls and mcp.execute inner calls before any transport request", async () => {
    const runtime = makeRuntime();
    await runtime.refresh();
    runtime.selectAll();
    const guard = vi.fn(async (_tool: unknown, args: Record<string, unknown>) => {
      if (JSON.stringify(args).includes("blocked.test")) throw new Error("Scope denied: blocked.test");
    });
    const scoped = new McpScopedRuntime(runtime, { mode: "all" }, guard);

    const blocked = await scoped.callTool("mcp.alpha.lookup", { id: "1", url: "https://blocked.test/a" });
    expect(blocked).toMatchObject({ ok: false, output: "Scope denied: blocked.test" });
    expect(transportCalls).toHaveLength(0);

    const code = 'const x = await call("mcp.alpha.lookup", {id:"2", url:"https://blocked.test/b"}); return {x};';
    const viaCode = await executeMcpCode(scoped, code);
    expect(viaCode.ok).toBe(false);
    expect(viaCode.output).toContain("Scope denied: blocked.test");
    expect(transportCalls).toHaveLength(0);

    const allowed = await scoped.callTool("mcp.alpha.lookup", { id: "3" });
    expect(allowed).toMatchObject({ ok: true, output: "alpha:3" });
    expect(guard).toHaveBeenCalledTimes(3);
    expect(transportCalls).toHaveLength(1);
  });
});

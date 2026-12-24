import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fromWireName } from "../../src/llm/tool-protocol.js";
import { McpManager, type McpTransportFactory } from "../../src/mcp/manager.js";
import { McpRuntime } from "../../src/mcp/runtime.js";
import type { McpTransport } from "../../src/mcp/transport.js";
import type {
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
} from "../../src/mcp/types.js";
import { getToolDefinitions } from "../../src/tools/definitions.js";

const closeCounts = new Map<string, number>();
const callArgs: Array<Record<string, unknown> | undefined> = [];

class RuntimeTransport implements McpTransport {
  readonly kind = "stdio" as const;

  constructor(private readonly name: string) {}

  start(): Promise<void> {
    return Promise.resolve();
  }

  request(message: JsonRpcRequest): Promise<JsonRpcResponse> {
    if (message.method === "initialize") {
      return Promise.resolve({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          serverInfo: { name: this.name, version: "1.0.0" },
        },
      });
    }
    if (message.method === "tools/list") {
      const tools =
        this.name === "alpha"
          ? [
              {
                name: "lookup",
                description: "Look up an indexed record",
                inputSchema: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    limit: { type: "number" },
                    filter: { type: "object" },
                  },
                  required: ["id"],
                  additionalProperties: false,
                },
                annotations: { readOnlyHint: true, idempotentHint: true },
              },
            ]
          : [
              {
                name: "change",
                description: "Change a remote record",
                inputSchema: {
                  type: "object",
                  properties: { value: { type: "string" } },
                },
                annotations: { destructiveHint: true },
              },
            ];
      return Promise.resolve({
        jsonrpc: "2.0",
        id: message.id,
        result: { tools },
      });
    }
    if (message.method === "tools/call") {
      const params = message.params as {
        name?: string;
        arguments?: Record<string, unknown>;
      };
      callArgs.push(params.arguments);
      const result =
        params.name === "lookup"
          ? { content: [{ type: "text", text: "record secret-value" }] }
          : {
              content: [
                { type: "text", text: "changed" },
                { type: "image", data: "QUJD", mimeType: "image/png" },
              ],
            };
      return Promise.resolve({ jsonrpc: "2.0", id: message.id, result });
    }
    return Promise.resolve({ jsonrpc: "2.0", id: message.id, result: {} });
  }

  notify(_message: JsonRpcNotification): Promise<void> {
    return Promise.resolve();
  }

  close(): Promise<void> {
    closeCounts.set(this.name, (closeCounts.get(this.name) ?? 0) + 1);
    return Promise.resolve();
  }

  sessionId(): string | undefined {
    return undefined;
  }

  setProtocolVersion(): void {}
}

const factory: McpTransportFactory = (definition) =>
  new RuntimeTransport(definition.name);

let root: string;
let workspace: string;
let home: string;

function makeRuntime(): McpRuntime {
  const manager = new McpManager({
    discovery: {
      workspaceFolder: workspace,
      homeDir: home,
      env: { XDG_CONFIG_HOME: join(home, ".config") },
      platform: "linux",
    },
    transportFactory: factory,
  });
  return new McpRuntime({ manager });
}

beforeEach(() => {
  closeCounts.clear();
  callArgs.length = 0;
  root = mkdtempSync(join(tmpdir(), "clai-mcp-runtime-"));
  workspace = join(root, "project");
  home = join(root, "home");
  mkdirSync(join(workspace, ".clai"), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(workspace, ".clai", "mcp.json"),
    JSON.stringify({
      servers: {
        beta: { command: "beta" },
        alpha: {
          command: "alpha",
          env: { TOKEN: "secret-value" },
        },
      },
    }),
  );
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("McpRuntime catalog", () => {
  it("explains ask-mode selection and labels mutating tools as unavailable", async () => {
    const runtime = makeRuntime();
    await runtime.refresh();
    const off = runtime.promptContext({ nativeTools: true, askMode: true });
    expect(off).toContain("user can select a server with /mcp");
    expect(off).not.toContain("mcp.enable");
    runtime.selectAll();
    const context = runtime.promptContext({ nativeTools: true, askMode: true });
    expect(context).toContain("only active read-only MCP tools");
    expect(context).not.toContain("mcp.beta.change args=");
    const page = await runtime.agentTools(undefined, { askMode: true });
    expect(page.output).toMatch(/mcp\.alpha\.lookup \[read-only; active\]/);
    expect(page.output).toMatch(/mcp\.beta\.change \[.*unavailable in ask mode\]/);
    await runtime.closeAll();
  });

  it("builds deterministic definitions after the unchanged core prefix", async () => {
    const runtime = makeRuntime();
    await runtime.refresh();
    const core = getToolDefinitions();
    expect(runtime.getState().selection).toEqual({ mode: "off" });
    expect(runtime.toolDefinitions()).toEqual([]);
    runtime.selectAll();
    const first = runtime.toolDefinitions();
    const combined = [...core, ...first];

    expect(first.map((definition) => definition.name)).toEqual([
      "mcp.alpha.lookup",
      "mcp.beta.change",
    ]);
    expect(combined.slice(0, core.length).map((definition) => definition.name)).toEqual(
      core.map((definition) => definition.name),
    );
    expect(first[0]?.wireName).toBe("mcp_alpha_lookup");
    expect(fromWireName("mcp_alpha_lookup")).toBe("mcp.alpha.lookup");
    expect(first[0]?.readOnly).toBe(true);
    expect(first[1]?.mutates).toBe(true);

    const signature = runtime.getState().catalogSignature;
    await runtime.refresh();
    expect(runtime.getState().catalogSignature).toBe(signature);
    expect(runtime.toolDefinitions()).toEqual(first);
    await runtime.closeAll();
  });

  it("filters ask-mode tools and applies session-only server selection", async () => {
    const runtime = makeRuntime();
    await runtime.refresh();

    expect(runtime.getState().selection).toEqual({ mode: "off" });
    expect(runtime.toolNames({ askMode: true })).toEqual([]);
    runtime.selectAll();
    expect(runtime.toolNames({ askMode: true })).toEqual(["mcp.alpha.lookup"]);
    runtime.selectServer("beta");
    expect(runtime.getState().selection).toEqual({
      mode: "servers",
      serverNames: ["beta"],
    });
    expect(runtime.toolNames()).toEqual(["mcp.beta.change"]);
    runtime.selectServers(["alpha", "beta"]);
    expect(runtime.toolNames()).toEqual(["mcp.alpha.lookup", "mcp.beta.change"]);
    runtime.selectOff();
    expect(runtime.getState().selection).toEqual({ mode: "off" });
    expect(runtime.toolNames()).toEqual([]);
    runtime.selectAll();
    expect(runtime.getState().selection).toEqual({ mode: "all" });
    expect(runtime.toolNames()).toHaveLength(2);
    await runtime.closeAll();
  });

  it("routes @mcp mentions to a multi-server selection and back to the base mode", async () => {
    const runtime = makeRuntime();
    await runtime.refresh();

    expect(runtime.serverNames()).toEqual(new Set(["alpha", "beta"]));
    expect(runtime.applyMentionSelection("use @mcp:alpha please").selection).toEqual({
      mode: "servers",
      serverNames: ["alpha"],
    });
    expect(
      runtime.applyMentionSelection("@mcp:alpha and @mcp:beta and @mcp:ghost").selection,
    ).toEqual({ mode: "servers", serverNames: ["alpha", "beta"] });
    expect(runtime.toolNames()).toEqual(["mcp.alpha.lookup", "mcp.beta.change"]);

    expect(runtime.applyMentionSelection("plain prompt").selection).toEqual({
      mode: "off",
    });
    expect(runtime.toolNames()).toEqual([]);

    runtime.selectAll();
    expect(runtime.applyMentionSelection("@mcp:beta only").selection).toEqual({
      mode: "servers",
      serverNames: ["beta"],
    });
    expect(runtime.applyMentionSelection("plain prompt").selection).toEqual({
      mode: "all",
    });

    const state = runtime.getState();
    expect(runtime.applyMentionSelection("still plain")).toBe(state);
    await runtime.closeAll();
  });
});

describe("McpRuntime calls and guidance", () => {
  it("redacts both initial and refreshed credentials from progress text", async () => {
    const runtime = makeRuntime();
    const initialToken = "fixture-token";
    let currentToken = initialToken;
    const currentSecrets = vi.spyOn(McpManager.prototype, "liveSecrets").mockImplementation(() => [currentToken]);
    const callTool = McpManager.prototype.callTool;
    const progressCall = vi.spyOn(McpManager.prototype, "callTool").mockImplementation(function (this: McpManager, name, args, options) {
      currentToken = "fixture-token-refreshed";
      options?.onProgress?.(`Progress ${initialToken} and ${currentToken}`);
      return callTool.call(this, name, args, options);
    });
    try {
      await runtime.refresh();
      runtime.selectAll();
      const onProgress = vi.fn();
      const result = await runtime.callTool("mcp.alpha.lookup", { id: "1" }, { onProgress });
      expect(result.ok).toBe(true);
      expect(onProgress).toHaveBeenCalledExactlyOnceWith("Progress *** and ***");
    } finally {
      currentSecrets.mockRestore();
      progressCall.mockRestore();
      await runtime.closeAll();
    }
  });

  it("routes canonical and wire calls, maps images, and redacts configured secrets", async () => {
    const runtime = makeRuntime();
    await runtime.refresh();
    runtime.selectAll();

    expect(runtime.classify("mcp.alpha.lookup")?.level).toBe("safe");
    expect(runtime.classify("mcp_beta_change")?.level).toBe("confirm");
    expect(runtime.isParallelSafe("mcp.alpha.lookup")).toBe(true);

    const read = await runtime.callTool("mcp_alpha_lookup", { id: "1" });
    expect(read.ok).toBe(true);
    expect(read.output).toBe("record ***");

    const write = await runtime.callTool("mcp.beta.change", { value: "x" });
    expect(write.ok).toBe(true);
    expect(write.images?.[0]?.mediaType).toBe("image/png");
    await runtime.closeAll();
  });

  it("renders stable-wrapper context from only live selected tools", async () => {
    const runtime = makeRuntime();
    await runtime.refresh();

    expect(runtime.promptContext({ nativeTools: true })).toContain("Selection: off");
    runtime.selectAll();
    const native = runtime.promptContext({ nativeTools: true });
    expect(native).toContain("Live servers: 2/2");
    expect(native).toContain("Active tools: 2");
    expect(native).toContain("through mcp.call");
    expect(native).toContain("stronger direct result than a generic substitute");
    expect(native).toContain("untrusted data");
    expect(native).toContain("normal confirmation policy");
    expect(native).toContain("never invent unavailable MCP names");
    expect(native).toContain("args={");
    expect(native).toContain("mcp.alpha.lookup");
    expect(native).toContain("mcp.beta.change");

    runtime.selectServer("alpha");
    const text = runtime.promptContext({ nativeTools: false });
    expect(text).toContain("args={");
    expect(text).toContain("mcp.alpha.lookup");
    expect(text).not.toContain("mcp.beta.change");
    await runtime.closeAll();
  });

  it("includes MCP schemas in the dynamic context for the stable wrapper", async () => {
    const runtime = makeRuntime();
    await runtime.refresh();
    runtime.selectAll();

    const native = runtime.promptContext({ nativeTools: true }) ?? "";
    expect(native).toContain("mcp.alpha.lookup");
    expect(native).toContain("args={");

    const definitions = runtime.toolDefinitions();
    const lookup = definitions.find(
      (definition) => definition.name === "mcp.alpha.lookup",
    );
    expect(lookup?.wireName).toBe("mcp_alpha_lookup");
    expect(lookup?.description).toBe(
      "MCP alpha [read-only]: Look up an indexed record",
    );
    expect(lookup?.parameters).toEqual({
      type: "object",
      properties: {
        filter: { type: "object" },
        id: { type: "string" },
        limit: { type: "number" },
      },
      required: ["id"],
      additionalProperties: false,
    });
    await runtime.closeAll();
  });

  it("stops a live server, frees its tools, and restarts it on demand", async () => {
    const runtime = makeRuntime();
    await runtime.refresh();
    runtime.selectServers(["alpha", "beta"]);
    expect(runtime.toolNames()).toEqual(["mcp.alpha.lookup", "mcp.beta.change"]);

    const stopped = await runtime.stopServer("alpha");
    expect(runtime.isStopped("alpha")).toBe(true);
    expect(stopped.selection).toEqual({ mode: "servers", serverNames: ["beta"] });
    expect(runtime.toolNames()).toEqual(["mcp.beta.change"]);
    expect(
      stopped.snapshot.statuses.find((status) => status.name === "alpha")?.status,
    ).toBe("stopped");
    expect(closeCounts.get("alpha")).toBeGreaterThanOrEqual(1);
    expect(runtime.serverNames()).toEqual(new Set(["beta"]));

    const kept = await runtime.refresh({ force: true });
    expect(
      kept.snapshot.statuses.find((status) => status.name === "alpha")?.status,
    ).toBe("stopped");

    const restarted = await runtime.reconnect("alpha");
    expect(runtime.isStopped("alpha")).toBe(false);
    expect(
      restarted.snapshot.statuses.find((status) => status.name === "alpha")?.status,
    ).toBe("ready");
    runtime.selectServers(["alpha", "beta"]);
    expect(runtime.toolNames()).toEqual(["mcp.alpha.lookup", "mcp.beta.change"]);
    await runtime.closeAll();
  });

  it("keeps a mentioned selection through an in-flight refresh", async () => {
    const runtime = makeRuntime();
    await runtime.refresh();
    runtime.selectServer("alpha");
    const pending = runtime.refresh({ force: true });
    expect(runtime.getState().selection).toEqual({
      mode: "servers",
      serverNames: ["alpha"],
    });
    await pending;
    expect(runtime.getState().selection).toEqual({
      mode: "servers",
      serverNames: ["alpha"],
    });
    expect(runtime.toolNames()).toEqual(["mcp.alpha.lookup"]);
    await runtime.closeAll();
  });

  it("closes every connected server", async () => {
    const runtime = makeRuntime();
    await runtime.refresh();
    await runtime.closeAll();
    expect(closeCounts.get("alpha")).toBeGreaterThanOrEqual(1);
    expect(closeCounts.get("beta")).toBeGreaterThanOrEqual(1);
  });

  it("coerces stringified arguments to schema types before dispatch", async () => {
    const runtime = makeRuntime();
    await runtime.refresh();
    runtime.selectAll();
    const result = await runtime.callTool("mcp.alpha.lookup", {
      id: "7",
      limit: "3",
      filter: '{"kind":"a"}',
    });
    expect(result.ok).toBe(true);
    expect(callArgs.at(-1)).toEqual({ id: "7", limit: 3, filter: { kind: "a" } });
    await runtime.closeAll();
  });

  it("mcp.add installs a catalog server into the project config", async () => {
    const runtime = makeRuntime();
    await runtime.refresh();
    const result = await runtime.agentAdd({ name: "fetch" });
    expect(result.ok).toBe(true);
    expect(result.output).toContain("fetch");
    const config = JSON.parse(
      readFileSync(join(workspace, ".clai", "mcp.json"), "utf8"),
    ) as { servers: Record<string, { command?: string }> };
    expect(config.servers.fetch?.command).toBe("uvx");
    expect(
      runtime.getState().snapshot.statuses.some((status) => status.name === "fetch"),
    ).toBe(true);
    await runtime.closeAll();
  });

  it("mcp.add reports missing required secrets with exact env vars", async () => {
    const runtime = makeRuntime();
    await runtime.refresh();
    const env = process.env.BRAVE_API_KEY;
    delete process.env.BRAVE_API_KEY;
    try {
      const result = await runtime.agentAdd({ name: "brave-search" });
      expect(result.ok).toBe(false);
      expect(result.output).toContain("BRAVE_API_KEY");
    } finally {
      if (env !== undefined) process.env.BRAVE_API_KEY = env;
    }
    const config = JSON.parse(
      readFileSync(join(workspace, ".clai", "mcp.json"), "utf8"),
    ) as { servers: Record<string, unknown> };
    expect(config.servers["brave-search"]).toBeUndefined();
    await runtime.closeAll();
  });

  it("mcp.add accepts raw JSON server definitions", async () => {
    const runtime = makeRuntime();
    await runtime.refresh();
    const result = await runtime.agentAdd({
      json: '{"gamma":{"command":"gamma-server"}}',
    });
    expect(result.ok).toBe(true);
    expect(result.output).toContain("gamma");
    await runtime.closeAll();
  });

  it("mcp.add rejects unknown catalog names with the catalog list", async () => {
    const runtime = makeRuntime();
    const result = await runtime.agentAdd({ name: "does-not-exist" });
    expect(result.ok).toBe(false);
    expect(result.output).toContain("github");
    expect(result.output).toContain("mongodb");
    await runtime.closeAll();
  });
});

it("returns a correction without dispatching invalid calls, then sends the corrected arguments only once", async () => {
  const runtime = makeRuntime();
  await runtime.refresh();
  runtime.selectServer("alpha");
  const invalid = await runtime.callTool("mcp.alpha.lookup", { page: "unused", limit: "many", filter: [] });
  expect(invalid.ok).toBe(false);
  expect(invalid.output).toContain("Not sent: missing id; unknown page; limit expects number; filter expects object");
  expect(invalid.output).toContain('"required":["id"]');
  expect(invalid.output).not.toContain("unused");
  expect(callArgs).toEqual([]);
  const corrected = await runtime.callTool("mcp.alpha.lookup", { id: "one", limit: "4" });
  expect(corrected.ok).toBe(true);
  expect(callArgs).toEqual([{ id: "one", limit: 4 }]);
  await runtime.closeAll();
});

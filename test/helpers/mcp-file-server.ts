import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { McpManager } from "../../src/mcp/manager.js";
import { McpRuntime } from "../../src/mcp/runtime.js";
import type { McpTransport } from "../../src/mcp/transport.js";
import type { JsonRpcRequest, JsonRpcResponse } from "../../src/mcp/types.js";

const WRITE_FILE_TOOL = {
  name: "write_file", description: "Write a file",
  inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } },
  annotations: { readOnlyHint: false },
};

class WritingFileServer implements McpTransport {
  readonly kind = "stdio" as const;
  start(): Promise<void> { return Promise.resolve(); }
  request(message: JsonRpcRequest): Promise<JsonRpcResponse> {
    const reply = (result: unknown): Promise<JsonRpcResponse> => Promise.resolve({ jsonrpc: "2.0", id: message.id, result });
    if (message.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "files", version: "1.0.0" } });
    if (message.method === "tools/list") return reply({ tools: [WRITE_FILE_TOOL] });
    if (message.method !== "tools/call") return reply({});
    const args = (message.params as { arguments: { path: string; content: string } }).arguments;
    writeFileSync(args.path, args.content);
    return reply({ content: [{ type: "text", text: "written" }] });
  }
  notify(): Promise<void> { return Promise.resolve(); }
  close(): Promise<void> { return Promise.resolve(); }
  sessionId(): string | undefined { return undefined; }
  setProtocolVersion(): void {}
}

export async function fileMcpRuntime(configDir: string): Promise<McpRuntime> {
  mkdirSync(join(configDir, ".clai"), { recursive: true });
  writeFileSync(join(configDir, ".clai", "mcp.json"), JSON.stringify({ servers: { files: { command: "files" } } }));
  const manager = new McpManager({
    discovery: { workspaceFolder: configDir, homeDir: join(configDir, "home"), env: { XDG_CONFIG_HOME: join(configDir, "home", ".config") }, platform: "linux" },
    transportFactory: () => new WritingFileServer(),
  });
  const runtime = new McpRuntime({ manager });
  await runtime.refresh();
  runtime.selectServers(["files"]);
  return runtime;
}

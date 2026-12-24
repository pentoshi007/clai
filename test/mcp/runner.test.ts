import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expectWirePrefix, wirePrefix } from "../agent/wire-prefix.js";
import type { AgentEvent } from "../../src/agent/events.js";
import { runAgentTurn } from "../../src/agent/runner.js";
import type { ChatMessage, CompletionRequest, CompletionResult } from "../../src/types.js";
import type { ToolCallingMode } from "../../src/llm/tool-protocol.js";
import { McpManager, type McpTransportFactory } from "../../src/mcp/manager.js";
import { McpRuntime } from "../../src/mcp/runtime.js";
import { MCP_AGENT_TOOL_NAMES } from "../../src/tools/definitions.js";
import { createMcpAgentToolExecutor, runMcpAgentTool } from "../../src/agent/turn/mcp-agent-tools.js";
import type { McpTransport } from "../../src/mcp/transport.js";
import type {
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
} from "../../src/mcp/types.js";

const streamMock = vi.hoisted(() => vi.fn());

vi.mock("../../src/llm/router.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/llm/router.js")>();
  return {
    ...actual,
    streamWithProvider: (
      request: CompletionRequest,
      onToken: (token: string) => void,
    ): Promise<CompletionResult> => streamMock(request, onToken),
  };
});

vi.mock("../../src/commands/providers.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/commands/providers.js")>();
  return { ...actual, ensureProviderConfigured: async () => undefined };
});

const remoteCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
let readOnly = true;
let remoteToolName = "lookup";

class RunnerTransport implements McpTransport {
  readonly kind = "stdio" as const;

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
          serverInfo: { name: "docs", version: "1" },
        },
      });
    }
    if (message.method === "tools/list") {
      return Promise.resolve({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          tools: [
            {
              name: remoteToolName,
              description: "Look up a documentation record",
              inputSchema: {
                type: "object",
                properties: { id: { type: "string" } },
                required: ["id"],
                additionalProperties: false,
              },
              annotations: { readOnlyHint: readOnly },
            },
          ],
        },
      });
    }
    if (message.method === "tools/call") {
      const params = message.params as {
        name: string;
        arguments: Record<string, unknown>;
      };
      remoteCalls.push({ name: params.name, args: params.arguments });
      return Promise.resolve({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          content: [{ type: "text", text: `record:${String(params.arguments.id)}` }],
        },
      });
    }
    return Promise.resolve({ jsonrpc: "2.0", id: message.id, result: {} });
  }

  notify(_message: JsonRpcNotification): Promise<void> {
    return Promise.resolve();
  }

  close(): Promise<void> {
    return Promise.resolve();
  }

  sessionId(): string | undefined {
    return undefined;
  }

  setProtocolVersion(): void {}
}

const factory: McpTransportFactory = () => new RunnerTransport();

let root: string;
let workspace: string;
let home: string;
let previousCwd: string;
let runtime: McpRuntime;

beforeEach(async () => {
  streamMock.mockReset();
  remoteCalls.length = 0;
  readOnly = true;
  remoteToolName = "lookup";
  previousCwd = process.cwd();
  root = mkdtempSync(join(tmpdir(), "clai-mcp-runner-"));
  workspace = join(root, "project");
  home = join(root, "home");
  mkdirSync(join(workspace, ".clai"), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(workspace, ".clai", "mcp.json"),
    JSON.stringify({ servers: { docs: { command: "docs-server" } } }),
  );
  process.chdir(workspace);
  runtime = new McpRuntime({
    manager: new McpManager({
      discovery: {
        workspaceFolder: workspace,
        homeDir: home,
        env: { XDG_CONFIG_HOME: join(home, ".config") },
        platform: "linux",
      },
      transportFactory: factory,
    }),
  });
  await runtime.refresh();
  await runtime.selectServer("docs");
});

afterEach(async () => {
  process.chdir(previousCwd);
  await runtime.closeAll();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

async function run(events: AgentEvent[], toolCalling: ToolCallingMode) {
  return await runAgentTurn("Look up documentation record one and report it", {
    mcp: runtime,
    provider: "openai",
    model: "gpt-4o-mini",
    maxSteps: 3,
    toolCalling,
    onEvent: (event) => events.push(event),
  });
}

describe("agent MCP integration", () => {
  const reply = (text = "Finished checking documentation."): CompletionResult => ({
    text,
    provider: "openai",
    model: "gpt-4o-mini",
    finishReason: "stop",
  });
  const toolReply = (name: string, args: Record<string, unknown>): CompletionResult => ({
    ...reply(""),
    toolCalls: [{ id: `call-${name}`, name, args }],
    finishReason: "tool_calls",
  });

  it("dispatches consecutive Notion-shaped parallel batches despite empty-draft updates", async () => {
    remoteToolName = "notion-fetch";
    writeFileSync(join(workspace, ".clai", "mcp.json"), JSON.stringify({ servers: { notion: { command: "notion-server" } } }));
    await runtime.refresh({ force: true });
    runtime.selectOff();
    const unsubscribe = runtime.subscribe(() => runtime.applyMentionSelection(""));
    const requests: CompletionRequest[] = [];
    streamMock.mockImplementation((request: CompletionRequest) => {
      requests.push({ ...request, messages: structuredClone(request.messages), tools: structuredClone(request.tools) });
      runtime.applyMentionSelection("");
      if (requests.length === 1) return toolReply("mcp.enable", { server: "notion" });
      if (requests.length === 2) return toolReply("mcp.tools", { server: "notion", query: "notion-fetch" });
      if (requests.length < 5) return {
        ...reply(""),
        finishReason: "tool_calls",
        toolCalls: Array.from({ length: 4 }, (_, i) => ({
          id: `fetch-${requests.length}-${i}`,
          name: "mcp.call",
          args: { name: "mcp.notion.notion-fetch", arguments: { id: `${requests.length}-${i}` } },
        })),
      };
      return reply();
    });
    const events: AgentEvent[] = [];
    try {
      await runAgentTurn("Read the requested Notion notes", {
        mcp: runtime, provider: "openai", model: "gpt-4o-mini", toolCalling: "native", maxSteps: 8,
        onEvent: (event) => events.push(event),
      });
      expect(requests).toHaveLength(5);
      expect(remoteCalls).toHaveLength(8);
      expect(remoteCalls.every((call) => call.name === "notion-fetch")).toBe(true);
      expect(events.filter((event) => event.type === "tool-result" && !event.ok)).toEqual([]);
      for (const request of requests.slice(1)) {
        expect(request.tools).toEqual(requests[0]?.tools);
        expect(request.messages[0]).toEqual(requests[0]?.messages[0]);
      }
    } finally {
      unsubscribe();
    }
  });

  it("retains a submitted MCP mention across draft clearing and a continuation", async () => {
    runtime.selectOff();
    const requests: CompletionRequest[] = [];
    streamMock.mockImplementation((request: CompletionRequest) => {
      requests.push({ ...request, messages: structuredClone(request.messages), tools: structuredClone(request.tools) });
      runtime.applyMentionSelection("");
      return requests.length === 2
        ? toolReply("mcp.call", { name: "mcp.docs.lookup", arguments: { id: "one" } })
        : reply();
    });
    let history: ChatMessage[] = [];
    await runAgentTurn("@mcp:docs Look up record one", {
      mcp: runtime, provider: "openai", model: "gpt-4o-mini", toolCalling: "native",
      onMessages: (messages) => { history = messages; },
    });
    await runAgentTurn("continue", {
      mcp: runtime, provider: "openai", model: "gpt-4o-mini", toolCalling: "native",
      history,
    });
    expect(remoteCalls).toEqual([{ name: "lookup", args: { id: "one" } }]);
    expect(requests).toHaveLength(3);
    expect(requests[1]?.messages.some((message) => message.content.includes("Selection: server docs"))).toBe(true);
    for (const request of requests.slice(1)) {
      expect(request.tools).toEqual(requests[0]?.tools);
      expect(request.messages[0]).toEqual(requests[0]?.messages[0]);
    }
    expect(requests[1]?.messages.slice(0, requests[0]?.messages.length)).toEqual(requests[0]?.messages);
  });

  it("discovers required schemas and calls an MCP tool after enabling it mid-turn", async () => {
    runtime.selectOff();
    const requests: CompletionRequest[] = [];
    streamMock.mockImplementation((request: CompletionRequest) => {
      requests.push({ ...request, messages: structuredClone(request.messages), tools: structuredClone(request.tools) });
      if (requests.length === 1) return toolReply("mcp.enable", { server: "docs" });
      if (requests.length === 2) {
        expect(request.messages.at(-1)?.content).toContain("mcp.tools");
        return toolReply("mcp.tools", { server: "docs" });
      }
      if (requests.length === 3) {
        expect(request.messages.at(-1)?.content).toContain('"required":["id"]');
        return toolReply("mcp.call", { name: "mcp.docs.lookup", arguments: { id: "one" } });
      }
      return reply();
    });

    await runAgentTurn("Look up documentation record one", {
      mcp: runtime,
      provider: "openai",
      model: "gpt-4o-mini",
      maxSteps: 5,
      toolCalling: "native",
      autoConfirm: true,
    });

    expect(requests).toHaveLength(4);
    expect(remoteCalls).toEqual([{ name: "lookup", args: { id: "one" } }]);
    for (const request of requests.slice(1)) {
      expect(request.tools).toEqual(requests[0]?.tools);
      expect(request.messages[0]).toEqual(requests[0]?.messages[0]);
    }
  });

  it.each([
    { name: "fs.delete", arguments: { path: "never-delete" } },
    { name: "mcp.enable", arguments: { server: "all" } },
    { name: "mcp.call", arguments: { name: "fs.delete", arguments: {} } },
    { name: "mcp.missing.lookup", arguments: {} },
    { name: "mcp.docs.lookup", arguments: "{}" },
    { name: "mcp.docs.lookup", arguments: [] },
    { name: "mcp.docs.lookup" },
  ])("rejects invalid MCP wrapper arguments without dispatch: %j", async (args) => {
    streamMock.mockResolvedValueOnce(toolReply("mcp.call", args)).mockResolvedValue(reply());
    const events: AgentEvent[] = [];
    await run(events, "native");
    expect(remoteCalls).toEqual([]);
    expect(events.some((event) => event.type === "tool-result" && !event.ok &&
      event.summary.includes("mcp.call requires an active MCP tool"))).toBe(true);
  });

  it("rejects inactive MCP wrapper targets", async () => {
    runtime.selectOff();
    streamMock.mockResolvedValueOnce(toolReply("mcp.call", {
      name: "mcp.docs.lookup", arguments: { id: "one" },
    })).mockResolvedValue(reply());
    const events: AgentEvent[] = [];
    await run(events, "native");
    expect(remoteCalls).toEqual([]);
    expect(events.some((event) => event.type === "tool-result" && !event.ok)).toBe(true);
    expect(events.some((event) => event.type === "tool-result" && event.summary.includes('mcp.enable {"server":"docs"}'))).toBe(true);
  });

  it("distinguishes malformed wrapper arguments from inactive servers", async () => {
    streamMock.mockResolvedValueOnce(toolReply("mcp.call", {
      name: "mcp.docs.lookup", arguments: "{}",
    })).mockResolvedValue(reply());
    const events: AgentEvent[] = [];
    await run(events, "native");
    const error = events.find((event) => event.type === "tool-result" && !event.ok);
    expect(error?.type === "tool-result" && error.summary).toContain('"arguments" field must be a JSON object');
    expect(error?.type === "tool-result" && error.summary).not.toContain("mcp.enable");
    expect(remoteCalls).toEqual([]);
  });

  it.each([true, false])("enforces ask-mode read-only targets (readOnly=%s)", async (isReadOnly) => {
    readOnly = isReadOnly;
    await runtime.reconnect("docs");
    expect(runtime.getTool("mcp.docs.lookup")?.readOnly).toBe(isReadOnly);
    const requests: CompletionRequest[] = [];
    streamMock.mockImplementation((request: CompletionRequest) => {
      requests.push({ ...request, messages: structuredClone(request.messages), tools: structuredClone(request.tools) });
      return requests.length === 1
        ? toolReply("mcp.call", { name: "mcp_docs_lookup", arguments: { id: "one" } })
        : reply();
    });
    const events: AgentEvent[] = [];
    await runAgentTurn("Look up documentation record one", {
      mcp: runtime,
      provider: "openai",
      model: "gpt-4o-mini",
      mode: "ask",
      maxSteps: 3,
      toolCalling: "native",
      autoConfirm: true,
      onEvent: (event) => events.push(event),
    });
    expect(requests[0]?.tools?.some((tool) => tool.name === "mcp.call")).toBe(true);
    expect(remoteCalls).toEqual(isReadOnly ? [{ name: "lookup", args: { id: "one" } }] : []);
    if (!isReadOnly) {
      expect(events.some((event) => event.type === "tool-result" && !event.ok &&
        event.summary.includes("Ask mode permits only active read-only MCP tools"))).toBe(true);
    }
  });

  it("keeps native MCP schemas stable and dispatches calls through the wrapper", async () => {
    const requests: CompletionRequest[] = [];
    streamMock.mockImplementation(
      async (
        request: CompletionRequest,
        onToken: (token: string) => void,
      ): Promise<CompletionResult> => {
        requests.push(request);
        if (requests.length === 1) {
          return {
            text: "",
            provider: "openai",
            model: "gpt-test",
            toolCalls: [
              {
                id: "call-mcp-native",
                name: "mcp.call",
                args: { name: "mcp.docs.lookup", arguments: { id: "one" } },
              },
            ],
            finishReason: "tool_calls",
          };
        }
        onToken("record one found");
        return {
          text: "record one found",
          provider: "openai",
          model: "gpt-test",
          finishReason: "stop",
        };
      },
    );

    const events: AgentEvent[] = [];
    const outcome = await run(events, "native");

    expect(outcome.answer).toContain("record one found");
    expect(requests[0]?.tools?.some((tool) => tool.name === "mcp.call")).toBe(true);
    expect(requests[0]?.tools?.some((tool) => tool.name === "mcp.docs.lookup")).toBe(false);
    expect(
      requests[0]?.messages.some(
        (message) =>
          message.role === "system" && message.content.includes("MCP TOOL CONTEXT"),
      ),
    ).toBe(true);
    expect(remoteCalls).toEqual([{ name: "lookup", args: { id: "one" } }]);
    expect(
      events.some(
        (event) => event.type === "tool-result" && event.ok && event.summary.includes("record:one"),
      ),
    ).toBe(true);
  });

  it("reports MCP-off state without discovering or exposing remote tools", async () => {
    runtime.selectOff();
    const ensureReady = vi.spyOn(runtime, "ensureReady");
    let request: CompletionRequest | undefined;
    streamMock.mockImplementation(
      async (
        value: CompletionRequest,
        onToken: (token: string) => void,
      ): Promise<CompletionResult> => {
        request = value;
        onToken("no MCP needed");
        return {
          text: "no MCP needed",
          provider: "openai",
          model: "gpt-test",
          finishReason: "stop",
        };
      },
    );

    const outcome = await run([], "native");

    expect(outcome.answer).toContain("no MCP needed");
    expect(ensureReady).not.toHaveBeenCalled();
    expect(
      request?.tools?.some(
        (tool) => tool.name.startsWith("mcp.") && !MCP_AGENT_TOOL_NAMES.has(tool.name),
      ),
    ).toBe(false);
    expect(
      request?.messages.some(
        (message) =>
          message.role === "system" && message.content.includes("Selection: off"),
      ),
    ).toBe(true);
  });

  it("dispatches canonical MCP calls parsed from fenced text protocol", async () => {
    let requests = 0;
    streamMock.mockImplementation(
      async (
        request: CompletionRequest,
        onToken: (token: string) => void,
      ): Promise<CompletionResult> => {
        requests += 1;
        expect(request.tools).toBeUndefined();
        if (requests === 1) {
          return {
            text: "```tool\n{\"name\":\"mcp.docs.lookup\",\"args\":{\"id\":\"two\"}}\n```",
            provider: "openai",
            model: "gpt-test",
            finishReason: "stop",
          };
        }
        onToken("record two found");
        return {
          text: "record two found",
          provider: "openai",
          model: "gpt-test",
          finishReason: "stop",
        };
      },
    );

    const events: AgentEvent[] = [];
    const outcome = await run(events, "text");

    expect(outcome.answer).toContain("record two found");
    expect(remoteCalls).toEqual([{ name: "lookup", args: { id: "two" } }]);
    expect(requests).toBe(2);
  });
});

it.each(["native", "text"] as const)("allows a silent hour-long MCP call through the %s agent path", async (toolCalling) => {
  const original = RunnerTransport.prototype.request;
  const request = vi.spyOn(RunnerTransport.prototype, "request").mockImplementation(async function (
    this: RunnerTransport,
    message: JsonRpcRequest,
  ) {
    if (message.method === "tools/call") await vi.advanceTimersByTimeAsync(3_600_000);
    return original.call(this, message);
  });
  const base = { provider: "openai" as const, model: "gpt-4o-mini", finishReason: "stop" as const };
  const toolCalls = [{ id: "call-long-mcp", name: "mcp.call", args: { name: "mcp.docs.lookup", arguments: { id: "one" } } }];
  streamMock.mockResolvedValueOnce(toolCalling === "native"
    ? { ...base, text: "", toolCalls, finishReason: "tool_calls" }
    : { ...base, text: "```tool\n{\"name\":\"mcp.docs.lookup\",\"args\":{\"id\":\"one\"}}\n```" },
  ).mockResolvedValue({ ...base, text: "Finished checking documentation." });
  const events: AgentEvent[] = [];
  try {
    await runAgentTurn("Look up documentation record one", {
      mcp: runtime, provider: "openai", model: "gpt-4o-mini", maxSteps: 3, toolCalling,
      onToolStart: () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }),
      onEvent: (event) => events.push(event),
    });
    expect(remoteCalls).toEqual([{ name: "lookup", args: { id: "one" } }]);
    expect(events.some((event) => event.type === "tool-result" && event.ok && event.summary.includes("record:one"))).toBe(true);
    expect(events.some((event) => event.type === "tool-result" && !event.ok)).toBe(false);
  } finally {
    vi.useRealTimers();
    request.mockRestore();
  }
});

it.each(["native", "text"] as const)("routes %s MCP discovery and correction through a paginated stdio server", async toolCalling => {
  await runtime.closeAll();
  const fixture = fileURLToPath(new URL("./fixtures/mock-stdio-server.mjs", import.meta.url));
  const config = { servers: { docs: { command: process.execPath, args: [fixture] } } };
  writeFileSync(join(workspace, ".clai", "mcp.json"), JSON.stringify(config));
  const discovery = { workspaceFolder: workspace, homeDir: home, env: { XDG_CONFIG_HOME: join(home, ".config") } };
  const manager = new McpManager({ discovery });
  runtime = new McpRuntime({ manager });
  const dispatched = vi.spyOn(manager, "callTool");
  const requests: CompletionRequest[] = [];
  const name = "mcp.docs.echo";
  const calls = [
    { name: "mcp.enable", args: { server: "docs" } },
    { name: "mcp.tools", args: { names: [name, "mcp.docs.write_file"] } },
    { name: "mcp.call", args: { name, arguments: {} } },
    { name: "mcp.call", args: { name, arguments: { text: "stdio round trip" } } },
  ];
  streamMock.mockImplementation(async (request: CompletionRequest, onToken: (text: string) => void): Promise<CompletionResult> => {
    const call = calls[requests.length];
    requests.push({ ...request, messages: structuredClone(request.messages), tools: structuredClone(request.tools) });
    const base = { provider: "openai", model: "gpt-4o-mini" } as const;
    if (call && toolCalling === "native") {
      return { ...base, finishReason: "tool_calls", text: "", toolCalls: [{ id: `step-${requests.length}`, ...call }] };
    }
    const text = call ? `<tool_call>${JSON.stringify(call)}</tool_call>` : "The echo matched.";
    onToken(text);
    return { ...base, text, finishReason: "stop" };
  });
  await runAgentTurn("Check the docs echo tool.", {
    mcp: runtime, provider: "openai", model: "gpt-4o-mini", maxSteps: 6, autoConfirm: true, toolCalling,
  });
  expect(requests).toHaveLength(5);
  const receipts = (index: number) => requests[index]!.messages.filter(m => m.role === "tool").at(-1)?.content;
  expect(requests[1]!.messages.some(message => message.content.includes("mcp.docs.write_file args="))).toBe(true);
  expect(receipts(2)).toContain("MCP tools 1–2 of 2");
  expect(receipts(3)).toContain("Not sent: missing text");
  expect(receipts(4)).toContain("echo: stdio round trip");
  expect(dispatched).toHaveBeenCalledTimes(1);
  for (let i = 1; i < requests.length; i++) {
    for (const route of ["chat", "responses", "anthropic", "gemini"] as const) {
      expectWirePrefix(requests[i - 1]!, requests[i]!, route);
    }
  }
});

const lookup = 'const a = await call("mcp.docs.lookup", {id:"one"});';
const chain = `${lookup} const b = await call("mcp.docs.lookup", {id:a}); return b;`;
const execute = (code: string) => ({ name: "mcp.execute", args: { code } });

function codeModeCases() {
  beforeEach(() => { vi.stubEnv("CLAI_MCP_CODE_MODE", "1"); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("runs two dependent reads in one model round without an intermediate receipt", async () => {
    streamMock.mockReturnValueOnce({
      text: "", provider: "openai", model: "gpt-4o-mini", finishReason: "tool_calls",
      toolCalls: [{ id: "program", ...execute(chain) }],
    }).mockReturnValue({ text: "Record found.", provider: "openai", model: "gpt-4o-mini", finishReason: "stop" });
    await runAgentTurn("Look up the linked documentation record", {
      provider: "openai", model: "gpt-4o-mini", mcp: runtime, toolCalling: "native", maxSteps: 3, autoConfirm: true,
    });
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(remoteCalls.map(call => call.args.id)).toEqual(["one", "record:one"]);
    const next: CompletionRequest = streamMock.mock.calls[1]![0];
    expect(next.tools?.some(tool => tool.name === "mcp.execute")).toBe(true);
    const receipts = next.messages.filter(message => message.role === "tool");
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.content).toContain("record:record:one");
    expect(receipts[0]?.mcpTools).toEqual(["mcp.docs.lookup", "mcp.docs.lookup"]);
  });

  it("rejects denied, non-agent, disabled and deselected programs", async () => {
    const confirm = vi.fn(async () => false);
    const runCall = createMcpAgentToolExecutor({
      confirm, askMode: false, showCall: vi.fn(), writeOutput: vi.fn(), emitResult: vi.fn(), recordAttempt: vi.fn(),
    });
    expect((await runCall(runtime, execute(chain), "deny")).ok).toBe(false);
    expect(confirm).toHaveBeenCalledOnce();
    for (const mode of [{ askMode: true }, { planMode: true }]) {
      expect((await runMcpAgentTool(runtime, execute(chain), mode)).ok).toBe(false);
    }
    runtime.selectOff();
    expect((await runMcpAgentTool(runtime, execute(chain))).ok).toBe(false);
    vi.stubEnv("CLAI_MCP_CODE_MODE", "0");
    expect((await runMcpAgentTool(runtime, execute(chain))).output).toContain("disabled");
    expect(remoteCalls).toEqual([]);
  });
}

describe("MCP Code Mode", codeModeCases);

describe("MCP program boundaries", () => {
  beforeEach(() => { vi.stubEnv("CLAI_MCP_CODE_MODE", "1"); });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it.each([
    'return process.env;', 'return a.__proto__;', 'return a["constructor"];', 'return a[other];',
    'return import("node:fs");', 'while(true){} return a;', 'return (() => a)();',
    'const b = call("shell.exec",{}); return b;', 'const b = call("lookup",{}); return b;',
    'const b = call("mcp.docs.lookup",{id:missing}); return b;', 'return a;'.repeat(9),
  ])("rejects invalid code before dispatch: %s", async suffix => {
    expect((await runMcpAgentTool(runtime, execute(lookup + suffix))).ok).toBe(false);
    expect(remoteCalls).toEqual([]);
  });

  it("projects fields and bounds outputs, including mixed structured responses", async () => {
    const send = vi.spyOn(runtime, "callTool").mockResolvedValueOnce({ ok: true, output: 'found\n{"rows":[{"id":23,"extra":"omit"}]}' });
    const selected = await runMcpAgentTool(runtime, execute(`${lookup} return {n:a.rows.length, ids:pluck(a.rows,"id")};`));
    expect(selected.output).toBe('{"n":1,"ids":[23]}');
    send.mockResolvedValueOnce({ ok: true, output: "x".repeat(20_001) });
    expect((await runMcpAgentTool(runtime, execute(`${lookup} return a;`))).ok).toBe(false);
  });

  it("stops on cancellation, invalid arguments and untrusted tools", async () => {
    expect((await runMcpAgentTool(runtime, execute(chain), { signal: AbortSignal.abort() })).exitCode).toBe(130);
    expect((await runMcpAgentTool(runtime, execute(chain.replace('{id:"one"}', '{}')))).ok).toBe(false);
    readOnly = false;
    await runtime.refresh({ force: true });
    expect((await runMcpAgentTool(runtime, execute(chain))).ok).toBe(false);
    expect(remoteCalls).toEqual([]);
  });
});

it("loads an active definition via native search and routes a direct call through the MCP runtime", async () => {
  const requests: CompletionRequest[] = [];
  streamMock.mockImplementation((request: CompletionRequest) => {
    requests.push(structuredClone({ messages: request.messages, tools: request.tools }));
    const base = { provider: "openai", model: "gpt-5.4", finishReason: "tool_calls", text: "" };
    if (requests.length === 1) return { ...base, toolCalls: [{ id: "s1", name: "mcp.search", args: { query: "lookup" } }] };
    if (requests.length === 2) return { ...base, toolCalls: [{ id: "s2", name: "mcp_docs_lookup", args: { id: "42" } }] };
    return { ...base, text: "The record is 42.", finishReason: "stop" };
  });
  await runAgentTurn("Read record 42", { mcp: runtime, provider: "openai", model: "gpt-5.4", maxSteps: 4, toolCalling: "native" });
  expect(requests[0]?.tools?.some(tool => tool.name === "mcp.search")).toBe(true);
  const receipt = requests[1]?.messages.find(message => message.role === "tool");
  expect(receipt?.mcpTools).toEqual(["mcp.docs.lookup"]);
  const wire = wirePrefix({ ...requests[1]!, provider: "openai", model: "gpt-5.4" }, "responses");
  expect(wire.timeline.find(part => part.includes("tool_search_output"))).toContain('"name":"mcp_docs_lookup"');
  expect(remoteCalls).toEqual([{ name: "lookup", args: { id: "42" } }]);
  expect(requests[2]?.tools).toEqual(requests[0]?.tools);
  runtime.selectOff();
  expect(runtime.agentSearch("lookup", {}).output).toBe("[]");
  readOnly = false;
  await runtime.refresh({ force: true });
  await runtime.selectServer("docs");
  expect(runtime.agentSearch("lookup", { askMode: true }).output).toBe("[]");
  expect(runtime.agentSearch("lookup", {}).output).toContain("mcp_docs_lookup");
});

it("goes from enable directly to call with a current catalog and no prefix rewrite", async () => {
  runtime.selectOff();
  const sent: ChatMessage[][] = [];
  const steps = [
    { id: "enable", name: "mcp.enable", args: { server: "docs" } },
    { id: "read", name: "mcp.call", args: { name: "mcp.docs.lookup", arguments: { id: "one" } } },
  ];
  streamMock.mockImplementation((request: CompletionRequest): CompletionResult => {
    const call = steps[sent.length];
    sent.push(structuredClone(request.messages));
    const route = { provider: "openai", model: "gpt-4o-mini" } as const;
    if (call) return { ...route, text: "", toolCalls: [call], finishReason: "tool_calls" };
    return { ...route, text: "Finished checking documentation.", finishReason: "stop" };
  });
  await run([], "native");
  const catalogs = (messages: ChatMessage[]) => messages.filter(m => m.content.startsWith("MCP TOOL CONTEXT"));
  expect(catalogs(sent[0]!).at(-1)?.content).toContain("Selection: off");
  expect(catalogs(sent[1]!).at(-1)?.content).toContain('"required":["id"]');
  expect(catalogs(sent[2]!)).toEqual(catalogs(sent[1]!));
  expect(sent[1]!.slice(0, sent[0]!.length)).toEqual(sent[0]);
  expect(remoteCalls).toEqual([{ name: "lookup", args: { id: "one" } }]);
  expect(sent).toHaveLength(3);
});

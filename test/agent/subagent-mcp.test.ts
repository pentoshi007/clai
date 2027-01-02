import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, CompletionRequest, CompletionResult, NativeToolCall, ProviderId, ToolResult } from "../../src/types.js";
import type { SubagentWorkerInput } from "../../src/agent/subagents/types.js";
import { HACKER_REPORT_SECTIONS, HACKER_ROLES, type HackerSubagentRole } from "../../src/agent/subagents/hacker-types.js";
import type { EngagementScope } from "../../src/store/scope.js";
import { MCP_CONTEXT_PREFIX } from "../../src/agent/injected-blocks.js";
import { buildAnthropicBody } from "../../src/llm/anthropic.js";
import { McpManager, type McpTransportFactory } from "../../src/mcp/manager.js";
import { McpRuntime } from "../../src/mcp/runtime.js";
import type { McpTransport } from "../../src/mcp/transport.js";
import type { JsonRpcNotification, JsonRpcRequest, JsonRpcResponse } from "../../src/mcp/types.js";
import { HackerScopeGuard } from "../../src/agent/subagents/hacker-scope-guard.js";
import { SubagentMcp } from "../../src/agent/subagents/worker-mcp.js";
import { SubagentManager } from "../../src/agent/subagents/manager.js";

const streamMock = vi.hoisted(() => vi.fn());
const dialect = vi.hoisted(() => ({ value: "openai" }));

vi.mock("../../src/llm/router.js", () => ({ streamWithProvider: streamMock }));
vi.mock("../../src/llm/capability/tool-dialect.js", () => ({ resolveToolDialect: () => dialect.value }));
vi.mock("../../src/store/context-limits.js", () => ({ customContextLimit: () => undefined }));

import { runSubagent } from "../../src/agent/subagents/worker.js";

const transportCalls: Array<{ server: string; name: string; args: Record<string, unknown> }> = [];

class TestTransport implements McpTransport {
  readonly kind = "stdio" as const;
  constructor(private readonly server: string) {}
  start(): Promise<void> { return Promise.resolve(); }
  request(message: JsonRpcRequest): Promise<JsonRpcResponse> {
    if (message.method === "initialize") {
      return Promise.resolve({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: this.server, version: "1.0.0" } } });
    }
    if (message.method === "tools/list") {
      const tools = this.server === "docs"
        ? [{ name: "lookup", description: "Look up documentation records", inputSchema: { type: "object", properties: { q: { type: "string" }, url: { type: "string" } }, required: ["q"] }, annotations: { readOnlyHint: true, idempotentHint: true } }]
        : [{ name: "click", description: "Click page element", inputSchema: { type: "object", properties: { selector: { type: "string" }, url: { type: "string" } }, required: ["selector"] }, annotations: { readOnlyHint: false } }];
      return Promise.resolve({ jsonrpc: "2.0", id: message.id, result: { tools } });
    }
    if (message.method === "tools/call") {
      const params = message.params as { name: string; arguments?: Record<string, unknown> };
      const args = params.arguments ?? {};
      transportCalls.push({ server: this.server, name: params.name, args });
      const content = params.name === "lookup"
        ? [{ type: "text", text: `doc-result:${String(args.q)}` }]
        : [{ type: "text", text: "clicked-ok" }, { type: "image", data: "aW1n", mimeType: "image/png" }];
      return Promise.resolve({ jsonrpc: "2.0", id: message.id, result: { content } });
    }
    return Promise.resolve({ jsonrpc: "2.0", id: message.id, result: {} });
  }
  notify(_message: JsonRpcNotification): Promise<void> { return Promise.resolve(); }
  close(): Promise<void> { return Promise.resolve(); }
  sessionId(): string | undefined { return undefined; }
  setProtocolVersion(): void {}
}

const factory: McpTransportFactory = (definition) => new TestTransport(definition.name);

const RESEARCH_REPORT = [
  "Status: complete", "## Findings", "MCP returned the documentation record.",
  "## Evidence", "src/record.md:12 confirms the record.", "## Next steps", "None.", "## Coverage gaps", "None.",
].join("\n");

const IMPLEMENT_REPORT = [
  "Status: complete", "## Summary", "Called MCP browser tool.", "## Changes", "No changes",
  "## Verification", "Verified MCP result clicked-ok.", "## Handoff", "None.",
].join("\n");

function roleReport(role: HackerSubagentRole): string {
  return ["Status: complete", ...HACKER_REPORT_SECTIONS[role].flatMap((name) => [`## ${name}`, "Recorded evidence https://docs.example.test/ref:1"])].join("\n");
}

let root: string;
let workspace: string;
let runtimes: McpRuntime[];
let managers: SubagentManager[];

function makeRuntime(): McpRuntime {
  const manager = new McpManager({
    discovery: { workspaceFolder: workspace, homeDir: join(root, "home"), env: { XDG_CONFIG_HOME: join(root, "home", ".config") }, platform: "linux" },
    transportFactory: factory,
  });
  const runtime = new McpRuntime({ manager });
  runtimes.push(runtime);
  return runtime;
}

interface StepSpec { name: string; args?: Record<string, unknown>; text?: string }

function scriptSteps(steps: readonly StepSpec[], finalText: string): void {
  streamMock.mockReset();
  let index = 0;
  streamMock.mockImplementation(async (request: CompletionRequest) => {
    const step = steps[index++];
    const text = step?.text ?? "";
    const provider: ProviderId = request.provider ?? "openai";
    const model = request.model ?? "test-model";
    if (!step || step.name === "report") return { text: finalText, provider, model, finishReason: "stop" } satisfies CompletionResult;
    const call: NativeToolCall = { id: `call-${index}`, name: step.name, args: step.args ?? {} };
    if (dialect.value === "none") {
      const fenced = `\`\`\`tool\n${JSON.stringify({ name: step.name, args: step.args ?? {} })}\n\`\`\``;
      return { text: fenced, provider, model, finishReason: "stop" } satisfies CompletionResult;
    }
    return { text, provider, model, toolCalls: [call], finishReason: "tool_calls" } satisfies CompletionResult;
  });
}

function baseInput(runtime: McpRuntime | undefined, overrides: Partial<SubagentWorkerInput["run"]>, extra: Partial<SubagentWorkerInput> = {}): SubagentWorkerInput {
  const role = overrides.role;
  return {
    run: {
      id: `child-${Math.random().toString(36).slice(2, 8)}`, parentSessionId: "sess-mcp-test", title: "Child", prompt: "Use MCP tools to gather evidence",
      cwd: workspace, provider: "openai", model: "gpt-4.1", attempt: 1, status: "running", recovery: "fresh",
      createdAt: 1, startedAt: 1, updatedAt: 1, events: [],
      ...(role ? { role, targetDir: workspace, targetScope: { surfaceIds: ["S-1"], hosts: ["api.example.test"], routePrefixes: [], vulnFamilies: [], accountIds: [], leaseMode: "read_only", requiresBrowser: false, requiresOtpMail: false } } : { mode: overrides.mode ?? "research" }),
      ...overrides,
    },
    identity: role ? "hacker" : "developer",
    signal: new AbortController().signal,
    emit: () => undefined,
    authorize: vi.fn(async () => true),
    ...(runtime ? { mcp: runtime } : {}),
    ...extra,
  };
}

beforeEach(() => {
  transportCalls.length = 0;
  runtimes = [];
  managers = [];
  dialect.value = "openai";
  streamMock.mockReset();
  root = mkdtempSync(join(tmpdir(), "clai-sub-mcp-"));
  workspace = join(root, "project");
  mkdirSync(join(workspace, ".clai"), { recursive: true });
  mkdirSync(join(root, "home"), { recursive: true });
  writeFileSync(join(workspace, ".clai", "mcp.json"), JSON.stringify({ servers: { docs: { command: "docs" }, browser: { command: "browser" } } }));
});

afterEach(async () => {
  for (const manager of managers) manager.dispose();
  for (const runtime of runtimes) await runtime.closeAll();
  delete process.env.CLAI_MCP_CODE_MODE;
  rmSync(root, { recursive: true, force: true });
});

describe("subagent MCP access in developer and hacker identities", () => {
  it("discovers configured servers on the first list without a parent refresh", async () => {
    const runtime = makeRuntime();
    const worker = new SubagentMcp(runtime, { mode: "research" });
    const listed = await worker.run({ name: "mcp.list", args: {} }, {});
    expect(listed.output).toContain("docs: ready");
    const catalog = await worker.run({ name: "mcp.tools", args: { query: "documentation" } }, {});
    expect(catalog.output).toContain("mcp.docs.lookup");
    expect(catalog.output).toContain("mcp.enable");
    expect(runtime.getState().selection.mode).toBe("off");
  });

  it.each(["openai", "none"])("loads selected tools on the first %s request and keeps research catalogs read-only", async protocol => {
    dialect.value = protocol;
    const runtime = makeRuntime();
    runtime.selectAll();
    scriptSteps([{ name: "mcp.call", args: { name: "mcp.docs.lookup", arguments: { q: "layout" } } }], RESEARCH_REPORT);
    await runSubagent(baseInput(runtime, { mode: "research" }));
    const request: CompletionRequest = streamMock.mock.calls[0]![0];
    const catalog = request.messages.find(m => m.role === "system" && m.content.startsWith(MCP_CONTEXT_PREFIX));
    expect(catalog?.content).toContain("mcp.docs.lookup");
    expect(catalog?.content).not.toContain("mcp.browser.click");
    expect(transportCalls).toEqual([{ server: "docs", name: "lookup", args: { q: "layout" } }]);
    const worker = new SubagentMcp(runtime, { mode: "research" });
    const search = await worker.run({ name: "mcp.search", args: { query: "click" } }, {});
    expect(search.mcpTools).toEqual([]);
    const catalogPage = await worker.run({ name: "mcp.tools", args: { server: "browser" } }, {});
    expect(catalogPage.output).toContain("unavailable");
  });

  it("developer research subagent discovers, enables and calls read-only MCP tools and blocks mutating ones", async () => {
    const runtime = makeRuntime();
    await runtime.refresh();
    scriptSteps([
      { name: "mcp.list" },
      { name: "mcp.enable", args: { server: "docs" } },
      { name: "mcp.call", args: { name: "mcp.docs.lookup", arguments: { q: "idor" } } },
      { name: "mcp.call", args: { name: "mcp.browser.click", arguments: { selector: "#go" } } },
      { name: "report" },
    ], RESEARCH_REPORT);

    const result = await runSubagent(baseInput(runtime, { mode: "research" }));
    expect(typeof result).toBe("string");
    expect(result).toContain("Status: complete");
    expect(streamMock).toHaveBeenCalledTimes(5);
    expect(transportCalls).toEqual([{ server: "docs", name: "lookup", args: { q: "idor" } }]);
    const lastMessages = (streamMock.mock.calls[4]?.[0] as CompletionRequest).messages.map((m) => m.content).join("\n");
    expect(lastMessages).toContain("doc-result:idor");
    expect(lastMessages).toContain("read-only");
  });

  it("developer implement subagent runs mutating MCP tools with confirmation and receives result images", async () => {
    const runtime = makeRuntime();
    await runtime.refresh();
    const authorize = vi.fn(async () => true);
    scriptSteps([
      { name: "mcp.list" },
      { name: "mcp.enable", args: { server: "browser" } },
      { name: "mcp.call", args: { name: "mcp.browser.click", arguments: { selector: "#login" } } },
      { name: "report" },
    ], IMPLEMENT_REPORT);

    const input = baseInput(runtime, { mode: "implement", scope: [workspace] }, {
      authorize,
      workspace: { isolation: "shared", source: workspace, checkout: workspace, cwd: workspace },
    });
    const result = await runSubagent(input);
    expect(result).toContain("Status: complete");
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(transportCalls).toEqual([{ server: "browser", name: "click", args: { selector: "#login" } }]);
    const lastRequest = streamMock.mock.calls[3]?.[0] as CompletionRequest;
    const imageMessage = lastRequest.messages.find((m) => m.images?.length);
    expect(imageMessage?.images?.[0]).toMatchObject({ mediaType: "image/png", dataBase64: "aW1n" });
    expect(lastRequest.messages.map((m) => m.content).join("\n")).toContain("clicked-ok");
  });

  it.each(HACKER_ROLES)("hacker role %s can enable and call MCP tools via gateway and direct canonical names", async (role) => {
    const runtime = makeRuntime();
    await runtime.refresh();
    scriptSteps([
      { name: "mcp.enable", args: { server: "docs" } },
      { name: "mcp.docs.lookup", args: { q: role } },
      { name: "mcp.call", args: { name: "mcp.docs.lookup", arguments: { q: `${role}-2` } } },
      { name: "report" },
    ], roleReport(role));

    const result = await runSubagent(baseInput(runtime, { role }));
    expect(result).toContain("Status: complete");
    expect(transportCalls.map((entry) => entry.args)).toEqual([{ q: role }, { q: `${role}-2` }]);
    const tools = (streamMock.mock.calls[0]?.[0] as CompletionRequest).tools ?? [];
    const names = tools.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
    const enableTools = tools.filter((tool) => tool.name === "mcp.enable");
    expect(enableTools).toHaveLength(1);
    expect(enableTools[0]?.description).toContain("this subagent only");
  });

  it("emits unique MCP tool names for offensive hacker roles even with CLAI_MCP_CODE_MODE=1", async () => {
    process.env.CLAI_MCP_CODE_MODE = "1";
    const runtime = makeRuntime();
    await runtime.refresh();
    scriptSteps([{ name: "report" }], roleReport("hacker_tester"));
    const result = await runSubagent(baseInput(runtime, { role: "hacker_tester" }, {
      run: { ...baseInput(undefined, { role: "hacker_tester" }).run, provider: "anthropic", model: "claude-sonnet-4-5" },
    }));
    expect(result).toContain("Status: complete");
    const request = streamMock.mock.calls[0]?.[0] as CompletionRequest;
    const names = (request.tools ?? []).map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain("mcp.execute");
    expect(names).toContain("mcp.search");
    const body = JSON.parse(buildAnthropicBody(request, true)) as { tools: Array<{ name: string }> };
    const wireNames = body.tools.map((tool) => tool.name);
    expect(new Set(wireNames).size).toBe(wireNames.length);
  });

  it("supports MCP over text-fenced protocol including canonical and wire names", async () => {
    dialect.value = "none";
    const runtime = makeRuntime();
    await runtime.refresh();
    runtime.selectServers(["docs"]);
    const lookupTool = runtime.getTool("mcp.docs.lookup")!;
    scriptSteps([
      { name: "mcp.docs.lookup", args: { q: "fenced" } },
      { name: lookupTool.wireName, args: { q: "wire" } },
      { name: "mcp.call", args: { name: "mcp.docs.lookup", arguments: { q: "gateway" } } },
      { name: "report" },
    ], roleReport("hacker_tester"));

    const result = await runSubagent(baseInput(runtime, { role: "hacker_tester" }));
    expect(result).toContain("Status: complete");
    expect(transportCalls.map((entry) => entry.args.q)).toEqual(["fenced", "wire", "gateway"]);
    const systemPrompt = (streamMock.mock.calls[0]?.[0] as CompletionRequest).messages[0]?.content ?? "";
    expect(systemPrompt).toContain('"mcp.call"');
  });

  it.each(["hacker_tester", undefined] as const)("runs native MCP wire names like the main agent (role %s)", async (role) => {
    const runtime = makeRuntime();
    await runtime.refresh();
    runtime.selectServers(["docs"]);
    const lookupTool = runtime.getTool("mcp.docs.lookup")!;
    scriptSteps([
      { name: lookupTool.wireName, args: { q: "wire" } },
      { name: "mcp_call", args: { name: "mcp.docs.lookup", arguments: { q: "gateway" } } },
      { name: "report" },
    ], role ? roleReport(role) : RESEARCH_REPORT);
    const result = await runSubagent(baseInput(runtime, role ? { role } : {}));
    expect(result).toContain("Status: complete");
    expect(transportCalls.map((entry) => entry.args.q)).toEqual(["wire", "gateway"]);
  });

  it("keeps system[0], assignment and request.tools byte-identical and message history append-only across MCP calls and mcp.enable changes", async () => {
    const withMcp = makeRuntime();
    await withMcp.refresh();
    const steps: StepSpec[] = [
      { name: "mcp.list" },
      { name: "mcp.enable", args: { server: "docs" } },
      { name: "mcp.call", args: { name: "mcp.docs.lookup", arguments: { q: "cache" } } },
      { name: "mcp.enable", args: { server: "browser" } },
      { name: "report" },
    ];
    scriptSteps(steps, roleReport("hacker_tester"));
    const captured: CompletionRequest[] = [];
    const toolRefs: Array<CompletionRequest["tools"]> = [];
    streamMock.mockImplementationOnce(async (request: CompletionRequest) => {
      toolRefs.push(request.tools);
      captured.push(structuredClone({ ...request, signal: undefined, onGenerationProgress: undefined }));
      return { text: "", provider: "openai", model: "gpt-4.1", toolCalls: [{ id: "c1", name: "mcp.list", args: {} }], finishReason: "tool_calls" } satisfies CompletionResult;
    });
    const rest: StepSpec[] = steps.slice(1);
    let cursor = 0;
    streamMock.mockImplementation(async (request: CompletionRequest) => {
      toolRefs.push(request.tools);
      captured.push(structuredClone({ ...request, signal: undefined, onGenerationProgress: undefined }));
      const step = rest[cursor++];
      if (!step || step.name === "report") return { text: roleReport("hacker_tester"), provider: "openai", model: "gpt-4.1", finishReason: "stop" } satisfies CompletionResult;
      return { text: "", provider: "openai", model: "gpt-4.1", toolCalls: [{ id: `c${cursor + 1}`, name: step.name, args: step.args ?? {} }], finishReason: "tool_calls" } satisfies CompletionResult;
    });
    await runSubagent(baseInput(withMcp, { role: "hacker_tester", id: "fixed-cache-child" }));
    expect(captured.length).toBeGreaterThanOrEqual(5);

    const controlCaptured: CompletionRequest[] = [];
    streamMock.mockReset();
    streamMock.mockImplementation(async (request: CompletionRequest) => {
      controlCaptured.push(structuredClone({ ...request, signal: undefined, onGenerationProgress: undefined }));
      return { text: roleReport("hacker_tester"), provider: "openai", model: "gpt-4.1", finishReason: "stop" } satisfies CompletionResult;
    });
    await runSubagent(baseInput(undefined, { role: "hacker_tester", id: "fixed-cache-child" }));
    expect(captured[0]?.messages[0]).toEqual(controlCaptured[0]?.messages[0]);
    const withoutClock = (text: string | undefined) => text?.replace(/^Current time: .*$/m, "Current time:");
    expect(withoutClock(captured[0]?.messages[1]?.content)).toEqual(withoutClock(controlCaptured[0]?.messages[1]?.content));

    const firstToolsJson = JSON.stringify(captured[0]?.tools);
    for (let index = 1; index < captured.length; index++) {
      const prev = captured[index - 1]!;
      const next = captured[index]!;
      expect(next.messages.slice(0, prev.messages.length)).toEqual(prev.messages);
      expect(JSON.stringify(next.tools)).toBe(firstToolsJson);
      expect(toolRefs[index]).toBe(toolRefs[0]);
    }
    const countContexts = (messages: ChatMessage[]) => messages.filter((m) => m.role === "system" && m.content.startsWith(MCP_CONTEXT_PREFIX)).length;
    expect(countContexts(captured[0]!.messages)).toBe(1);
    const beforeLastEnable = countContexts(captured[3]!.messages);
    expect(countContexts(captured[4]!.messages)).toBe(beforeLastEnable + 1);
  });

  it("keeps Anthropic system and tools wire prefix unchanged across rounds and supports native mcp.search JSON schemas", async () => {
    dialect.value = "native";
    const runtime = makeRuntime();
    await runtime.refresh();
    scriptSteps([
      { name: "mcp.enable", args: { server: "docs" } },
      { name: "mcp.search", args: { query: "lookup documentation" } },
      { name: "report" },
    ], RESEARCH_REPORT);

    const requests: CompletionRequest[] = [];
    streamMock.mockImplementation(async (request: CompletionRequest) => {
      requests.push(structuredClone({ ...request, signal: undefined, onGenerationProgress: undefined }));
      const index = requests.length;
      if (index === 1) return { text: "", provider: "anthropic", model: "claude-sonnet-4-5", toolCalls: [{ id: "a1", name: "mcp.enable", args: { server: "docs" } }], finishReason: "tool_calls" } satisfies CompletionResult;
      if (index === 2) return { text: "", provider: "anthropic", model: "claude-sonnet-4-5", toolCalls: [{ id: "a2", name: "mcp.search", args: { query: "lookup documentation" } }], finishReason: "tool_calls" } satisfies CompletionResult;
      return { text: RESEARCH_REPORT, provider: "anthropic", model: "claude-sonnet-4-5", finishReason: "stop" } satisfies CompletionResult;
    });

    const result = await runSubagent(baseInput(runtime, { mode: "research" }, {
      run: { ...baseInput(undefined, { mode: "research" }).run, provider: "anthropic", model: "claude-sonnet-4-5" },
    }));
    expect(result).toContain("Status: complete");
    expect(requests).toHaveLength(3);
    expect(requests[0]?.tools?.some((tool) => tool.name === "mcp.search")).toBe(true);

    const searchResult = requests[2]?.messages.find((m) => m.role === "tool" && m.toolCallId === "a2");
    expect(searchResult?.content).toBeDefined();
    const parsedSearch: unknown = JSON.parse(searchResult!.content);
    expect(Array.isArray(parsedSearch)).toBe(true);

    const bodies = requests.map((req) => JSON.parse(buildAnthropicBody(req, true)) as { system: unknown; tools: unknown[]; messages: unknown[] });
    expect(JSON.stringify(bodies[1]!.system)).toBe(JSON.stringify(bodies[0]!.system));
    expect(JSON.stringify(bodies[2]!.system)).toBe(JSON.stringify(bodies[0]!.system));
    expect(JSON.stringify(bodies[1]!.tools)).toBe(JSON.stringify(bodies[0]!.tools));
    const baseCount = bodies[1]!.tools.length;
    expect(JSON.stringify(bodies[2]!.tools.slice(0, baseCount))).toBe(JSON.stringify(bodies[1]!.tools));
  });

  it("runs two concurrent subagents on the same runtime with independent MCP selections and leaves main selection untouched", async () => {
    const runtime = makeRuntime();
    await runtime.refresh();
    expect(runtime.getState().selection).toEqual({ mode: "off" });

    const turns = { docs: 0, browser: 0 };
    streamMock.mockImplementation(async (request: CompletionRequest) => {
      const isDocs = request.messages.some((m) => m.content.includes("DOCS_TASK"));
      const server = isDocs ? "docs" : "browser";
      const turn = turns[server]++;
      const provider: ProviderId = request.provider ?? "openai";
      const model = request.model ?? "gpt-4.1";
      if (turn === 0) {
        return { text: "", provider, model, finishReason: "tool_calls", toolCalls: [{ id: `${server}-e`, name: "mcp.enable", args: { server } }] } satisfies CompletionResult;
      }
      if (turn === 1) {
        const args = isDocs ? { name: "mcp.docs.lookup", arguments: { q: "parallel-docs" } } : { name: "mcp.browser.click", arguments: { selector: "#parallel" } };
        return { text: "", provider, model, finishReason: "tool_calls", toolCalls: [{ id: `${server}-c`, name: "mcp.call", args }] } satisfies CompletionResult;
      }
      const report = isDocs ? RESEARCH_REPORT : IMPLEMENT_REPORT;
      return { text: report, provider, model, finishReason: "stop" } satisfies CompletionResult;
    });

    const docsInput = baseInput(runtime, { mode: "research", prompt: "DOCS_TASK" });
    const browserInput = baseInput(runtime, { mode: "implement", prompt: "BROWSER_TASK", scope: [workspace] }, {
      workspace: { isolation: "shared", source: workspace, checkout: workspace, cwd: workspace },
    });
    const [a, b] = await Promise.all([runSubagent(docsInput), runSubagent(browserInput)]);
    expect(a).toContain("Status: complete");
    expect(b).toContain("Status: complete");
    expect(transportCalls).toHaveLength(2);
    expect(transportCalls.some((c) => c.server === "docs" && c.name === "lookup" && c.args.q === "parallel-docs")).toBe(true);
    expect(transportCalls.some((c) => c.server === "browser" && c.name === "click")).toBe(true);
    expect(runtime.getState().selection).toEqual({ mode: "off" });
  });

  it("passes mcp runtime and permission authorizer through SubagentManager to research children", async () => {
    const runtime = makeRuntime();
    await runtime.refresh();
    const seen: SubagentWorkerInput[] = [];
    const authorize = vi.fn(async () => true);
    const manager = new SubagentManager("sess-manager-mcp", {
      mcp: runtime,
      authorize,
      worker: async (input) => { seen.push(input); return RESEARCH_REPORT; },
    });
    managers.push(manager);
    manager.setEnabled(true);
    manager.start({ title: "research-mcp", prompt: "research via mcp", cwd: workspace, provider: "openai", model: "gpt-4.1", mode: "research" });
    await vi.waitFor(() => expect(manager.list()[0]?.status).toBe("completed"));
    expect(seen).toHaveLength(1);
    expect(seen[0]?.mcp).toBe(runtime);
    expect(seen[0]?.authorize).toBeDefined();
  });
});

describe("hacker subagent MCP scope and permission enforcement", () => {
  const activeScope: EngagementScope = { authorizedTargets: ["api.example.test"], excludedTargets: ["excluded.example.test"] };

  function scopeGuardFor(role: HackerSubagentRole, scope?: EngagementScope): HackerScopeGuard {
    return new HackerScopeGuard({
      role, targetDir: workspace, runDir: join(workspace, ".clai-orchestration", "runs", "c"), sharedDir: join(workspace, "shared"),
      ownedSurfaceIds: ["S-1"], sessionId: "sess-mcp-test", loadScope: async () => scope,
    });
  }

  it("lets reviewer and reporter use MCP docs, local calls and authorized URLs while blocking excluded URLs", async () => {
    const runtime = makeRuntime();
    await runtime.refresh();
    runtime.selectServers(["docs", "browser"]);

    const reviewer = new SubagentMcp(runtime, { mode: "research", role: "hacker_reviewer", scopeGuard: scopeGuardFor("hacker_reviewer", activeScope) });
    expect((await reviewer.run({ name: "mcp.docs.lookup", args: { q: "no-url" } }, {})).ok).toBe(true);
    expect((await reviewer.run({ name: "mcp.call", args: { name: "mcp.docs.lookup", arguments: { q: "docs", url: "https://docs.example.org/advisory" } } }, {})).ok).toBe(true);
    const live = await reviewer.run({ name: "mcp.call", args: { name: "mcp.docs.lookup", arguments: { q: "live", url: "https://api.example.test/hit" } } }, {});
    expect(live.ok).toBe(true);
    expect(transportCalls).toHaveLength(3);

    const excluded = await reviewer.run({ name: "mcp.call", args: { name: "mcp.docs.lookup", arguments: { q: "ex", url: "https://excluded.example.test/" } } }, {});
    expect(excluded.ok).toBe(false);
    expect(excluded.output).toContain("excluded");
    expect(transportCalls).toHaveLength(3);
  });

  it("keeps tester MCP target URLs inside active EngagementScope for mcp.call, canonical and mcp.execute calls", async () => {
    process.env.CLAI_MCP_CODE_MODE = "1";
    const runtime = makeRuntime();
    await runtime.refresh();
    runtime.selectServers(["docs", "browser"]);
    const tester = new SubagentMcp(runtime, { mode: "research", role: "hacker_tester", scopeGuard: scopeGuardFor("hacker_tester", activeScope), authorize: async () => true });

    const unlisted = await tester.run({ name: "mcp.call", args: { name: "mcp.browser.click", arguments: { selector: "#a", url: "https://other.example.test/" } } }, {});
    expect(unlisted.ok).toBe(false);
    expect(unlisted.output).toContain("OUT_OF_SCOPE");
    expect(transportCalls).toHaveLength(0);

    const direct = await tester.run({ name: "mcp.browser.click", args: { selector: "#b", url: "https://api.example.test/ok" } }, {});
    expect(direct.ok).toBe(true);
    expect(transportCalls).toHaveLength(1);

    const code = 'const x = await call("mcp.docs.lookup", {q:"x", url:"https://other.example.test/leak"}); return {x};';
    const viaCode = await tester.run({ name: "mcp.execute", args: { code } }, {});
    expect(viaCode.ok).toBe(false);
    expect(viaCode.output).toContain("OUT_OF_SCOPE");
    expect(transportCalls).toHaveLength(1);
  });

  it("denies non-readOnly MCP target calls when permission authorizer declines and never calls transport", async () => {
    const runtime = makeRuntime();
    await runtime.refresh();
    runtime.selectServers(["docs", "browser"]);
    const authorize = vi.fn(async () => false);
    const mcp = new SubagentMcp(runtime, { mode: "implement", authorize });

    const denied = await mcp.run({ name: "mcp.call", args: { name: "mcp.browser.click", arguments: { selector: "#x" } } }, {});
    expect(denied.ok).toBe(false);
    expect(denied.output).toContain("Denied by the session permission policy");
    expect(transportCalls).toHaveLength(0);

    const readOnly = await mcp.run({ name: "mcp.call", args: { name: "mcp.docs.lookup", arguments: { q: "free" } } }, {});
    expect(readOnly.ok).toBe(true);
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(transportCalls).toHaveLength(1);
  });

  it("returns helpful schema and availability errors for malformed mcp.call and unselected tools", async () => {
    const runtime = makeRuntime();
    await runtime.refresh();
    const mcp = new SubagentMcp(runtime, { mode: "implement" });
    const badArgs = await mcp.run({ name: "mcp.call", args: { name: "mcp.docs.lookup", arguments: "not-object" } }, {});
    expect(badArgs.ok).toBe(false);
    expect(badArgs.output).toContain("arguments");

    const unselected = await mcp.run({ name: "mcp.call", args: { name: "mcp.docs.lookup", arguments: { q: "x" } } }, {});
    expect(unselected.ok).toBe(false);
    expect(unselected.output).toContain("mcp.docs.lookup");
    expect(transportCalls).toHaveLength(0);
  });
});

describe("subagent REA activation guidance and permissions", () => {
  it("allows full-control workers to enable REA as instructed while blocking setup and other settings changes", async () => {
    const runtime = makeRuntime();
    const agentRea = vi.spyOn(runtime, "agentRea").mockResolvedValue({ ok: true, output: "REA enabled", exitCode: 0 });
    const worker = new SubagentMcp(runtime, { mode: "research", role: "hacker_tester" });

    const enabled = await worker.run({ name: "rea.manage", args: { action: "enable" } }, {});
    expect(enabled.ok).toBe(true);
    expect(agentRea).toHaveBeenCalledTimes(1);
    expect(agentRea.mock.calls[0]?.[0]).toBe("enable");

    for (const action of ["setup", "install", "update", "disable", "reconnect"]) {
      const denied = await worker.run({ name: "rea.manage", args: { action } }, {});
      expect(denied.ok).toBe(false);
      expect(denied.output).toContain("Only the parent can change REA settings");
    }
    expect(agentRea).toHaveBeenCalledTimes(1);
  });

  it("points read-only research workers to mcp.enable for REA instead of unavailable rea.manage or user /rea commands", async () => {
    const runtime = makeRuntime();
    const worker = new SubagentMcp(runtime, { mode: "research" });
    const context = worker.scoped.promptContext({ nativeTools: true });
    expect(context).toContain('mcp.enable {"server":"clai-rea"}');
    expect(context).not.toContain('rea.manage {"action":"enable"}');

    const listed = await worker.run({ name: "mcp.list", args: {} }, {});
    expect(listed.output).toContain('mcp.enable {"server":"clai-rea"}');
    expect(listed.output).not.toContain('rea.manage {"action":"enable"}');

    const emptyCatalog = await worker.run({ name: "mcp.tools", args: { server: "clai-rea" } }, {});
    expect(emptyCatalog.output).toContain('mcp.enable {"server":"clai-rea"}');
    expect(emptyCatalog.output).not.toContain('rea.manage {"action":"enable"}');

    const unavailable = worker.scoped.unavailableToolMessage("mcp.clai-rea.inspect");
    expect(unavailable).toContain('mcp.enable {"server":"clai-rea"}');
    expect(unavailable).not.toContain('rea.manage {"action":"enable"}');
  });
});

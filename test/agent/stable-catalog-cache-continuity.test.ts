import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { declaredAnswer } from "../helpers/declared-answer.js";
import { runAgentTurn } from "../../src/agent/runner.js";
import { executeAutomaticCompaction } from "../../src/agent/turn/automatic-compaction-execution.js";
import { createSessionPolicy } from "../../src/agent/session-policy.js";
import { successfulRequestSnapshot } from "../../src/llm/routing/attempt-request.js";
import { buildAnthropicBody } from "../../src/llm/anthropic.js";
import { geminiBody } from "../../src/llm/gemini.js";
import { buildChatBody } from "../../src/llm/wire/chat-body.js";
import { tokenHarborBreakpointMode } from "../../src/llm/tokenharbor-cache.js";
import { buildResponsesBody } from "../../src/llm/responses-request.js";
import { withSessionAffinity } from "../../src/llm/session-affinity.js";
import { META_STREAM_TERMINAL } from "../../src/llm/stream-terminal.js";
import type { ToolCallingMode } from "../../src/llm/tool-protocol.js";
import { burpDastSessionDefinition } from "../../src/mcp/burp-dast.js";
import { McpManager, type McpTransportFactory } from "../../src/mcp/manager.js";
import { McpRuntime } from "../../src/mcp/runtime.js";
import type { McpTransport, McpTransportHandlers } from "../../src/mcp/transport.js";
import type {
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
  McpToolDescriptor,
} from "../../src/mcp/types.js";
import type { SkillMeta } from "../../src/skills/types.js";
import { bundledSkillMetas } from "../../src/skills/bundled.js";
import { SKILLS_CATALOG_PREFIX } from "../../src/skills/catalog.js";
import type { ChatMessage, CompletionRequest, CompletionResult } from "../../src/types.js";
import { clearSessionScope, saveSessionScope } from "../../src/store/scope.js";
import { isRequestContextSystemMessage } from "../../src/llm/system-messages.js";
import * as reaInstaller from "../../src/rea/install.js";
import { reaConnection } from "../../src/rea/connection.js";
import { seedRea } from "../helpers/rea-runtime.js";

const streamMock = vi.hoisted(() => vi.fn());
const skillState = vi.hoisted(() => ({ skills: [] as SkillMeta[] }));
const extraTools = new Map<string, McpToolDescriptor[]>();
const remoteCalls: Array<{ name: string; args: Record<string, unknown> }> = [];

vi.mock("../../src/llm/router.js", async (importActual) => ({
  ...await importActual<typeof import("../../src/llm/router.js")>(),
  streamWithProvider: (
    request: CompletionRequest,
    onToken: (token: string) => void,
    options: { onSuccessfulRequest?: (snapshot: ReturnType<typeof successfulRequestSnapshot>) => void } = {},
  ): Promise<CompletionResult> => streamMock(request, onToken, options),
}));

vi.mock("../../src/commands/providers.js", async (importActual) => ({
  ...await importActual<typeof import("../../src/commands/providers.js")>(),
  ensureProviderConfigured: async () => undefined,
}));

vi.mock("../../src/skills/registry.js", async (importActual) => ({
  ...await importActual<typeof import("../../src/skills/registry.js")>(),
  getSkillIndex: async () => ({
    skills: skillState.skills,
    roots: [],
    names: new Set(skillState.skills.map((skill) => skill.name)),
    scannedAt: Date.now(),
    truncated: false,
  }),
}));

class CatalogTransport implements McpTransport {
  readonly kind = "stdio" as const;
  private handlers: McpTransportHandlers | undefined;

  constructor(private readonly serverName: string) {}

  start(): Promise<void> {
    return Promise.resolve();
  }

  setHandlers(handlers: McpTransportHandlers): void {
    this.handlers = handlers;
  }

  request(message: JsonRpcRequest): Promise<JsonRpcResponse> {
    if (message.method === "initialize") {
      return Promise.resolve({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          serverInfo: { name: this.serverName, version: "1" },
        },
      });
    }
    if (message.method === "tools/list") {
      const tool = this.serverName === "docs"
        ? {
            name: "lookup",
            description: "Look up a documentation record",
            inputSchema: {
              type: "object",
              properties: { id: { type: "string" } },
              required: ["id"],
              additionalProperties: false,
            },
          }
        : {
            name: "query",
            description: "Query a search catalog",
            inputSchema: {
              type: "object",
              properties: { query: { type: "string" } },
              required: ["query"],
              additionalProperties: false,
            },
          };
      return Promise.resolve({
        jsonrpc: "2.0",
        id: message.id,
        result: { tools: [tool, ...(extraTools.get(this.serverName) ?? [])] },
      });
    }
    if (message.method === "tools/call") {
      const params = message.params as { name: string; arguments: Record<string, unknown>; _meta?: { progressToken: string } };
      remoteCalls.push({ name: params.name, args: params.arguments });
      if (this.serverName === "clai-rea" && params._meta?.progressToken) {
        this.handlers?.notification({
          jsonrpc: "2.0", method: "notifications/progress",
          params: { progressToken: params._meta.progressToken, progress: 1, message: "fixture startup progress" },
        });
      }
      return Promise.resolve({
        jsonrpc: "2.0",
        id: message.id,
        result: { content: [{ type: "text", text: `record:${String(params.arguments.id)}` }] },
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

const transportFactory: McpTransportFactory = (definition) =>
  new CatalogTransport(definition.name);

type CapturedRequest = Pick<CompletionRequest, "messages" | "tools">;

function withoutCacheControl(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutCacheControl);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "cache_control")
      .map(([key, entry]) => [key, withoutCacheControl(entry)]),
  );
}

function contentBlocks(messages: Array<{ role: string; content: string | unknown[] }>): unknown[] {
  return messages.flatMap(({ role, content }) =>
    (typeof content === "string" ? [{ type: "text", text: content }] : content)
      .map((block) => ({ role, block: withoutCacheControl(block) })),
  );
}

function chatMessages(messages: Array<Record<string, unknown>>): unknown[] {
  return messages.map((message) => {
    const clean = withoutCacheControl(message) as Record<string, unknown>;
    const content = clean.content;
    if (Array.isArray(content) && content.length === 1 && content[0]?.type === "text") {
      clean.content = content[0].text;
    }
    return clean;
  });
}

function expectWirePrefixes(requests: readonly CapturedRequest[]): void {
  withSessionAffinity("mcp-cache-regression", () => {
    const bodies = requests.map((request) => {
      const anthropic = JSON.parse(buildAnthropicBody({
        ...request, provider: "anthropic", model: "claude-sonnet-4-5",
      }, false));
      const gemini = JSON.parse(geminiBody({ ...request, provider: "gemini", model: "gemini-2.5-pro" }));
      const responses = JSON.parse(buildResponsesBody({
        baseUrl: "https://api.openai.com/v1",
        providerId: "openai",
        displayName: "OpenAI",
        artifactDialect: "openai-compatible",
        terminalPolicy: META_STREAM_TERMINAL,
        instructionsField: "leading-instructions",
        buildHeaders: () => ({}),
        reasoningPayload: () => undefined,
        bodyExtras: () => ({}),
      }, { ...request, model: "gpt-4o-mini", stream: false }));
      return [
        ...([
          ["openai", "gpt-4o-mini"],
          ["mistral", "mistral-large-latest"],
          ["openrouter", "gpt-4o-mini"],
          ["sarvam", "deepseekv4.1-flash-1017-interactive"],
          ["explabs", "gpt-4o-mini"],
          ["fireworks", "gpt-4o-mini"],
          ["cline", "anthropic/claude-sonnet-4.6"],
          ["cline", "qwen/qwen3-coder"],
          ["tokenharbor", "claude-sonnet-5.5"],
          ["tokenharbor", "kimi-k3"],
        ] as const).map(([providerId, model]) => {
          const chat = JSON.parse(buildChatBody({
            ...request, providerId, model, stream: false,
            ...(providerId === "sarvam" ? { forwardSessionAffinity: false } : {}),
            ...(providerId === "tokenharbor" ? { ephemeralCacheBreakpoints: tokenHarborBreakpointMode(model) } : {}),
          }));
          return {
            prefix: { tools: chat.tools, key: chat.prompt_cache_key ?? chat.session_id ?? chat.prompt_cache_isolation_key },
            timeline: chatMessages(chat.messages),
          };
        }),
        { prefix: { tools: anthropic.tools, system: anthropic.system }, timeline: contentBlocks(anthropic.messages) },
        {
          prefix: { tools: gemini.tools, system: gemini.systemInstruction },
          timeline: gemini.contents.flatMap(({ role, parts }: { role: string; parts: unknown[] }) =>
            parts.map((part) => ({ role, part })),
          ) as unknown[],
        },
        { prefix: { tools: responses.tools, instructions: responses.instructions }, timeline: responses.input as unknown[] },
      ];
    });
    for (let index = 1; index < bodies.length; index++) {
      for (let dialect = 0; dialect < bodies[index]!.length; dialect++) {
        const previous = bodies[index - 1]![dialect]!;
        const current = bodies[index]![dialect]!;
        expect(JSON.stringify(current.prefix)).toBe(JSON.stringify(previous.prefix));
        expect(JSON.stringify(current.timeline.slice(0, previous.timeline.length))).toBe(
          JSON.stringify(previous.timeline),
        );
      }
    }
  });
}

let root: string;
let workspace: string;
let previousCwd: string;
let runtime: McpRuntime;

beforeEach(async () => {
  streamMock.mockReset();
  skillState.skills = [];
  extraTools.clear();
  remoteCalls.length = 0;
  previousCwd = process.cwd();
  root = mkdtempSync(join(tmpdir(), "clai-stable-catalog-cache-"));
  workspace = join(root, "workspace");
  mkdirSync(join(workspace, ".clai"), { recursive: true });
  writeFileSync(
    join(workspace, ".clai", "mcp.json"),
    JSON.stringify({
      servers: {
        docs: { command: "docs-server" },
        search: { command: "search-server" },
      },
    }),
  );
  process.chdir(workspace);
  runtime = new McpRuntime({
    manager: new McpManager({
      discovery: {
        workspaceFolder: workspace,
        homeDir: join(root, "home"),
        env: { XDG_CONFIG_HOME: join(root, "home", ".config") },
        platform: "linux",
      },
      transportFactory,
    }),
  });
  await runtime.refresh();
  runtime.selectOff();
});

afterEach(async () => {
  await runtime.closeAll();
  process.chdir(previousCwd);
  rmSync(root, { recursive: true, force: true });
});

function toolReply(
  toolCalling: ToolCallingMode,
  call: { name: string; args: Record<string, unknown> },
  id: string,
  onToken: (token: string) => void,
): CompletionResult {
  const route = { provider: "openai", model: "gpt-4o-mini" } as const;
  if (toolCalling === "text") {
    const text = `\`\`\`tool\n${JSON.stringify(call)}\n\`\`\``;
    onToken(text);
    return { ...route, text, finishReason: "stop" };
  }
  return { ...route, text: "", finishReason: "tool_calls", toolCalls: [{ ...call, id }] };
}

function captureRequests(respond: (
  request: CompletionRequest, onToken: (text: string) => void, round: number,
) => CompletionResult | Promise<CompletionResult>): CapturedRequest[] {
  const requests: CapturedRequest[] = [];
  streamMock.mockImplementation(async (
    request: CompletionRequest, onToken: (text: string) => void,
    options: { onSuccessfulRequest?: (snapshot: ReturnType<typeof successfulRequestSnapshot>) => void },
  ) => {
    requests.push({ messages: structuredClone(request.messages), ...(request.tools ? { tools: structuredClone(request.tools) } : {}) });
    options.onSuccessfulRequest?.(successfulRequestSnapshot("openai", "gpt-4o-mini", request));
    return respond(request, onToken, requests.length);
  });
  return requests;
}

it.each(["native", "text"] as const)("appends Agent task changes to a stable %s request prefix", async (toolCalling) => {
  const calls = [
    { name: "plan.create", args: { goal: "Editor navigation and focus", tasks: ["Diagnose the editor issue", "Fix keyboard navigation"] } },
    { name: "task.update", args: { taskId: "t1", state: "in_progress" } },
    { name: "task.add", args: { tasks: [{ title: "Check focus on close", dependencies: ["t2"] }] } },
    { name: "plan.update", args: { goal: "Editor navigation, focus and resizing", tasks: ["Verify narrow terminals"] } },
    { name: "task.add", args: { title: "Check the resize shortcut", position: 4 } },
  ];
  const requests: CapturedRequest[] = [];
  streamMock.mockImplementation(async (request: CompletionRequest, onToken: (token: string) => void) => {
    const call = calls[requests.length];
    requests.push(structuredClone({ messages: request.messages, tools: request.tools }));
    return call ? toolReply(toolCalling, call, `task-${requests.length}`, onToken) : declaredAnswer(request, "Tasks ready.", onToken);
  });
  await runAgentTurn("Track the editor fix. Open the first task, add a focus check and insert the shortcut check fourth before testing narrow terminals.", {
    provider: "openai", model: "gpt-4o-mini", session: createSessionPolicy(`task-cache-${toolCalling}`),
    maxSteps: 7, toolCalling, autoConfirm: true,
  });
  expect(requests).toHaveLength(6);
  const blocks = requests.at(-2)!.messages.filter(message => message.content.startsWith("ACTIVE PLAN"));
  expect(blocks).toHaveLength(4);
  expect(blocks[0]!.content).toContain("[t1] (pending) Diagnose the editor issue");
  expect(blocks[1]!.content).toContain("t1: pending → in_progress");
  expect(blocks[2]!.content).toContain("[t3] (pending) Check focus on close");
  expect(blocks[2]!.content).toContain("[depends: t2]");
  expect(blocks[3]!.content).toContain("Goal: Editor navigation, focus and resizing");
  expect(blocks[3]!.content).toContain("[t4] (pending) Verify narrow terminals");
  expect(blocks[3]!.content).not.toContain("Diagnose the editor issue");
  expect(blocks.slice(1).every(block => block.content.startsWith("ACTIVE PLAN UPDATE"))).toBe(true);
  const updated = requests.at(-1)!.messages.filter(message => message.content.startsWith("ACTIVE PLAN"));
  expect(updated).toHaveLength(5);
  expect(updated.at(-1)!.content).toContain("1. [t1] (in_progress) Diagnose the editor issue");
  expect(updated.at(-1)!.content).toContain("4. [t5] (pending) Check the resize shortcut");
  expect(updated.at(-1)!.content).toContain("5. [t4] (pending) Verify narrow terminals");
  expectWirePrefixes(requests);
});

it.each(["native", "text"] as const)("reuses retained reads and catalogs across %s turns while forwarding changed content", async (toolCalling) => {
  const path = join(workspace, "example.ts");
  const original = "export const value = 1;\n".repeat(500).trim();
  const changed = original.replace("value = 1", "value = 2");
  writeFileSync(path, original);
  runtime.selectServer("docs");
  const requests: CapturedRequest[] = [];
  const outputs: string[] = [];
  streamMock.mockImplementation(async (request: CompletionRequest, onToken: (token: string) => void) => {
    requests.push(structuredClone({ messages: request.messages, tools: request.tools }));
    if (requests.length % 2 === 0) return declaredAnswer(request, "Reviewed.", onToken);
    const call = { name: "fs.read", args: { path } };
    return toolReply(toolCalling, call, `read-${requests.length}`, onToken);
  });
  const session = createSessionPolicy(`read-cache-${toolCalling}`);
  let history: ChatMessage[] = [];
  for (const revision of [1, 2, 3]) {
    if (revision === 3) writeFileSync(path, changed);
    await runAgentTurn(`Review example.ts for revision ${revision}.`, {
      mcp: runtime, provider: "openai", model: "gpt-4o-mini", session, history,
      maxSteps: 3, toolCalling, autoConfirm: true,
      onMessages: (messages) => { history = messages; },
      onToolResult: (call, result) => { if (call.name === "fs.read") outputs.push(result.output); },
    });
  }
  expect(requests).toHaveLength(6);
  expect(outputs).toEqual([original, original, changed]);
  const sent = requests.at(-1)!.messages;
  const reads = sent.filter((message) => message.role === "tool" && message.name === "fs.read");
  expect(reads).toHaveLength(3);
  expect(reads[0]?.content).toContain(original);
  expect(reads[1]?.content).toContain("duplicate tool output");
  expect(reads[1]?.content.length).toBeLessThan(500);
  expect(reads[2]?.content).toContain(changed);
  expect(sent.filter((message) => message.content.includes("MCP TOOL CONTEXT"))).toHaveLength(1);
  expectWirePrefixes(requests);
});

it.each(["native", "text"] satisfies ToolCallingMode[])("preserves provider prefixes through bundled skill and reference loading in %s mode", async (toolCalling) => {
  const requests: CapturedRequest[] = [];
  const skill = bundledSkillMetas().find(meta => meta.name === "clai-superman-skill")!;
  const controls = [
    { name: "skill.load", args: { name: skill.name } },
    { name: "fs.read", args: { path: join(skill.dir, "references", "novel-research.md") } },
  ];
  streamMock.mockImplementation(async (
    request: CompletionRequest,
    onToken: (token: string) => void,
    options: { onSuccessfulRequest?: (snapshot: ReturnType<typeof successfulRequestSnapshot>) => void },
  ): Promise<CompletionResult> => {
    requests.push({ messages: structuredClone(request.messages), ...(request.tools ? { tools: structuredClone(request.tools) } : {}) });
    options.onSuccessfulRequest?.(successfulRequestSnapshot("openai", "gpt-4o-mini", request));
    const control = controls[requests.length - 2];
    if (control) return {
      text: "", provider: "openai", model: "gpt-4o-mini", finishReason: "tool_calls",
      toolCalls: [{ id: `skill-${requests.length}`, ...control }],
    };
    return declaredAnswer(request, "Fixture evidence reviewed.", onToken);
  });
  const session = createSessionPolicy(`bundled-skill-cache-${toolCalling}`, "hacker");
  let history: CompletionRequest["messages"] = [];
  const run = (prompt: string) => runAgentTurn(prompt, {
    mcp: runtime, provider: "openai", model: "gpt-4o-mini", session, history,
    maxSteps: 6, toolCalling, autoConfirm: true,
    onMessages: (messages) => { history = messages; },
  });
  await run("Review the supplied fixture evidence without using tools.");
  expect(requests).toHaveLength(1);
  skillState.skills = [skill];
  await run("Continue the controlled vulnerability research using the applicable security skill and its research reference.");
  expect(requests).toHaveLength(4);
  const load = requests[2]!.messages.find((message) => message.role === "tool" && message.name === "skill.load");
  expect(load?.ok).toBe(true);
  expect(load?.content).toContain("The investigation loop");
  expect(load?.content).not.toContain("A useful harness:");
  const reference = requests[3]!.messages.find((message) => message.role === "tool" && message.name === "fs.read");
  expect(reference?.ok).toBe(true);
  expect(reference?.content).toContain("A useful harness:");
  const retained = structuredClone(history);
  await run("Continue the same fixture investigation without repeating skill or reference reads.");
  expect(requests).toHaveLength(5);
  expect(requests[4]!.messages.slice(1, retained.length + 1)).toEqual(retained);
  expect(requests[4]!.messages.filter((message) => message.role === "tool" && message.name === "skill.load")).toHaveLength(1);
  expect(requests[0]!.messages[0]!.content).not.toContain(skill.file);
  expect(requests[0]!.messages[0]!.content).not.toContain(SKILLS_CATALOG_PREFIX);
  expect(requests[1]!.messages.some((message) => message.content.includes(SKILLS_CATALOG_PREFIX))).toBe(true);
  expect(requests[1]!.messages[0]).toEqual(requests[0]!.messages[0]);
  expect(requests[1]!.messages.some((message) => message.content.includes(`load ${skill.name} before investigating`))).toBe(true);
  for (let index = 1; index < requests.length; index += 1) {
    expect(requests[index]!.tools).toEqual(requests[0]!.tools);
    const previous = requests[index - 1]!.messages;
    expect(requests[index]!.messages.slice(0, previous.length)).toEqual(previous);
  }
  expectWirePrefixes(requests);
});

async function recordCatalogTransitions(toolCalling: ToolCallingMode) {
  const requests = captureRequests((request, onToken, round) => declaredAnswer(request, `turn ${round} complete`, onToken));
  const session = createSessionPolicy("stable-catalog-cache");
  let history: ChatMessage[] = [
    { role: "user", content: `Synthetic retained evidence:\n${"evidence ".repeat(18_000)}` },
    { role: "assistant", content: "The retained evidence has been reviewed." },
  ];
  const turn = (prompt: string) => runAgentTurn(prompt, {
    mcp: runtime, provider: "openai", model: "gpt-4o-mini", history, session, maxSteps: 1, toolCalling,
    onMessages: messages => { history = messages; },
  });
  await turn("Continue reviewing the retained evidence without using tools.");
  skillState.skills = [{
    name: "release-audit", description: "Audit release readiness and CI evidence.",
    dir: join(workspace, ".clai", "skills", "release-audit"),
    file: join(workspace, ".clai", "skills", "release-audit", "SKILL.md"),
    scope: "project", tool: "clai", root: workspace,
  }];
  for (const server of ["docs", "search", null, "docs", null]) {
    if (server) runtime.selectServer(server);
    else runtime.selectOff();
    await turn("Continue reviewing the retained evidence after catalog changes.");
  }
  return requests;
}

it.each(["native", "text"] satisfies ToolCallingMode[])("keeps stable tools, the system prompt, and prior wire content across %s catalog transitions", async (toolCalling) => {
  const requests = await recordCatalogTransitions(toolCalling);

  expect(requests).toHaveLength(6);
  const stableTools = requests[0]!.tools;
  const stableSystem = requests[0]!.messages[0];
  if (toolCalling === "native") {
    expect(stableTools?.some((tool) => tool.name === "mcp.call")).toBe(true);
    expect(stableTools?.some((tool) => tool.name === "skill.load")).toBe(true);
  } else expect(stableTools).toBeUndefined();
  expect(stableSystem?.role).toBe("system");

  for (let index = 1; index < requests.length; index += 1) {
    const previous = requests[index - 1]!;
    const current = requests[index]!;
    expect(current.tools).toEqual(stableTools);
    expect(current.messages[0]).toEqual(stableSystem);
    expect(current.messages.slice(0, previous.messages.length)).toEqual(previous.messages);
  }

  const latestMcpContext = (index: number): string =>
    [...requests[index]!.messages]
      .reverse()
      .find((message) => message.content.includes("MCP TOOL CONTEXT"))
      ?.content ?? "";
  expect(requests[1]!.messages.some((message) => message.content.includes("AVAILABLE SKILLS"))).toBe(true);
  expect(latestMcpContext(0)).toContain("Selection: off");
  expect(latestMcpContext(1)).toContain("mcp.docs.lookup");
  expect(latestMcpContext(2)).toContain("mcp.search.query");
  expect(latestMcpContext(3)).toContain("Selection: off");
  expect(latestMcpContext(4)).toContain("mcp.docs.lookup");
  expect(latestMcpContext(5)).toContain("Selection: off");
  expectWirePrefixes(requests);
});

it.each(["native", "text"] as const)("keeps prior %s wire bytes when Burp DAST is set up, reconfigured, and deselected", async (toolCalling) => {
  const requests: CapturedRequest[] = [];
  streamMock.mockImplementation(async (
    request: CompletionRequest,
    onToken: (token: string) => void,
    options: { onSuccessfulRequest?: (snapshot: ReturnType<typeof successfulRequestSnapshot>) => void },
  ) => {
    requests.push(structuredClone({ messages: request.messages, tools: request.tools }));
    options.onSuccessfulRequest?.(successfulRequestSnapshot("openai", "gpt-4o-mini", request));
    return declaredAnswer(request, "Review noted.", onToken);
  });
  const session = createSessionPolicy(`burp-dast-wire-${toolCalling}`);
  let history: ChatMessage[] = [];
  const turn = async (prompt: string): Promise<void> => {
    await runAgentTurn(prompt, {
      mcp: runtime, provider: "openai", model: "gpt-4o-mini", history, session, maxSteps: 1, toolCalling,
      onMessages: (messages) => { history = messages; },
    });
  };

  await turn("Continue the review.");
  const cases = [["list_sites", "fixture-dast-key-one"], ["list_issues", "fixture-dast-key-two"]] as const;
  for (const [name, key] of cases) {
    extraTools.set("burp-dast", [{ name, annotations: { readOnlyHint: true } }]);
    await runtime.registerSessionServer(burpDastSessionDefinition("https://dast.example.test/mcp/v1", key));
    await turn("@mcp:burp-dast Continue the review.");
  }
  runtime.selectOff();
  await turn("Continue without MCP.");

  expect(requests).toHaveLength(4);
  expectWirePrefixes(requests);
  const latestMcpContext = (index: number): string | undefined => requests[index]?.messages
    .findLast((message) => message.content.startsWith("MCP TOOL CONTEXT"))?.content;
  expect(latestMcpContext(1)).toContain("mcp.burp-dast.list_sites");
  expect(latestMcpContext(2)).toContain("mcp.burp-dast.list_issues");
  expect(latestMcpContext(2)).not.toContain("mcp.burp-dast.list_sites");
  expect(latestMcpContext(3)).toContain("Selection: off");
  expect(JSON.stringify(requests)).not.toContain("fixture-dast-key-");
});

it.each(["native", "text"] as const)("sends current scope without changing the %s request prefix", async (toolCalling) => {
  const requests: CapturedRequest[] = [];
  streamMock.mockImplementation(async (request: CompletionRequest, onToken: (token: string) => void) => {
    requests.push(structuredClone({ messages: request.messages, tools: request.tools }));
    return declaredAnswer(request, "Public notice requested.", onToken);
  });
  const session = createSessionPolicy(`scope-wire-${toolCalling}`, "hacker");
  const policy = { authorizedTargets: ["ccrum.in"] };
  let history: ChatMessage[] = [];
  const revisions = [policy, { ...policy, excludedTargets: ["*.ccrum.in"] }, policy, undefined];
  for (const [index, scope] of revisions.entries()) {
    if (scope) await saveSessionScope(session.sessionId, scope);
    else await clearSessionScope(session.sessionId);
    await runAgentTurn(`When is the CCRUM clerk exam? Lookup ${index + 1}.`, {
      mcp: runtime, provider: "openai", model: "gpt-4o-mini", history, session, maxSteps: 1, toolCalling,
      onMessages: (messages) => { history = messages; },
    });
  }
  expect(requests).toHaveLength(revisions.length);
  const tails = requests.map(({ messages }) => messages.filter(isRequestContextSystemMessage).at(-1)?.content);
  expect(tails[0]).toContain("In scope: ccrum.in\nExcluded: none");
  expect(tails[1]).toContain("In scope: ccrum.in\nExcluded: *.ccrum.in");
  expect(tails[2]).toContain("In scope: ccrum.in\nExcluded: none");
  expect(tails[3]).toContain("Earlier scope rules no longer apply.");
  expect(requests.every(({ messages }) => !messages[0]?.content.includes("ccrum.in"))).toBe(true);
  expectWirePrefixes(requests);
});

it.each(["native", "text"] as const)("discovers a late tool without paging and restores its schema after %s compaction", async toolCalling => {
  extraTools.set("docs", Array.from({ length: 120 }, (_, index) => ({
    name: `record_${String(index).padStart(3, "0")}`,
    description: "Read one document.",
    inputSchema: { type: "object", properties: { id: { type: "string", minLength: 1 } }, required: ["id"] },
    annotations: { readOnlyHint: true },
  })));
  await runtime.refresh({ force: true });
  const requests: CapturedRequest[] = [];
  const name = "mcp.docs.record_119";
  const session = createSessionPolicy(`deferred-${toolCalling}`);
  let history: ChatMessage[] = [];
  const run = (prompt: string) => runAgentTurn(prompt, {
    mcp: runtime, provider: "openai", model: "gpt-4o-mini", session, history, toolCalling, autoConfirm: true,
    onMessages: messages => { history = messages; },
  });
  streamMock.mockImplementation((request: CompletionRequest, onToken: (text: string) => void) => {
    requests.push(structuredClone({ messages: request.messages, tools: request.tools }));
    const n = requests.length;
    if (n === 1) return toolReply(toolCalling, { name: "mcp.enable", args: { server: "docs" } }, "enable", onToken);
    if (n === 2 || n === 5) return toolReply(toolCalling, { name: "mcp.call", args: { name, arguments: { id: `item-${n}` } } }, `read-${n}`, onToken);
    return declaredAnswer(request, "Document checked.", onToken);
  });
  const prompt = "Read record_119 from docs.";
  await run(prompt);
  await run(prompt);
  expect(requests).toHaveLength(4);
  const hints = (index: number) => requests[index]!.messages.filter(m => m.content.startsWith("MCP TOOL SCHEMAS"));
  expect(hints(1)[0]?.content).toContain(`${name} args=`);
  expect(hints(3)).toEqual(hints(1));
  expectWirePrefixes(requests);
  const compacted = await executeAutomaticCompaction({
    messages: [requests[0]!.messages[0]!, ...history], tools: requests[0]!.tools, provider: "openai", model: "gpt-4o-mini",
    contextLimitTokens: 128_000, keepRecent: 2, forceDirectSinglePass: false, durableEnvelope: undefined,
    summarize: async () => "- Goal: verify the documents.\n- Decision: use the active service for record lookups.\n- Remaining work: read the next document.",
  });
  expect(compacted.summarized).toBe(true);
  history = compacted.messages.slice(1);
  expect(history.find(m => m.compaction)?.compaction?.mcpTools).toContain(name);
  expect(history.some(m => m.content.startsWith("MCP TOOL SCHEMAS"))).toBe(false);
  await run("Continue.");
  expect(hints(4)).toEqual(hints(1));
  const catalogs = requests[4]!.messages.filter(m => m.content.startsWith("MCP TOOL CONTEXT"));
  expect(catalogs).toHaveLength(1);
  expect(catalogs[0]?.content).toContain("Selection: server docs");
  expect(requests[4]!.tools).toEqual(requests[0]!.tools);
  expect(requests[4]!.messages[0]).toEqual(requests[0]!.messages[0]);
  expectWirePrefixes(requests.slice(4));
  expect(remoteCalls.map(call => call.name)).toEqual(["record_119", "record_119"]);
});

it("preserves prefixes across discovery, paging, calls, reconnects, sign-in results, and catalog refresh", async () => {
  extraTools.set("docs", Array.from({ length: 20 }, (_, index) => ({
    name: `record_${String(index).padStart(2, "0")}`,
    description: "Retrieve a documentation record",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  })));
  await runtime.refresh({ force: true });
  const controls: Array<{ name: string; args: Record<string, unknown> }> = [
    { name: "mcp.list", args: {} },
    { name: "mcp.enable", args: { server: "docs" } },
    { name: "mcp.tools", args: { server: "docs", query: "record", limit: 1 } },
    { name: "mcp.tools", args: { server: "docs", query: "record", limit: 1 } },
    { name: "mcp.tools", args: { server: "docs", query: "lookup" } },
    { name: "mcp.call", args: { name: "mcp.docs.lookup", arguments: { id: "one" } } },
    { name: "mcp.connect", args: { server: "docs" } },
    { name: "mcp.login", args: { server: "docs" } },
  ];
  vi.spyOn(runtime, "agentLogin").mockResolvedValue({ ok: true, output: "Signed in; server docs is ready." });
  const requests = captureRequests((request, onToken, round) => {
    const control = controls[round - 1];
    if (!control) return declaredAnswer(request, "Verified record one.", onToken);
    if (round === 4) {
      const cursor = /Next cursor: ([a-f0-9]+:\d+)/.exec(request.messages.at(-1)!.content)![1]!;
      control.args = { ...control.args, cursor };
    }
    return toolReply("native", control, `control-${round}`, onToken);
  });
  let history: CompletionRequest["messages"] = [];
  const session = createSessionPolicy("mcp-lifecycle-cache");
  const run = () => runAgentTurn("Continue inspecting the documentation records.", {
    mcp: runtime, provider: "openai", model: "gpt-4o-mini", session, history,
    maxSteps: 12, toolCalling: "native", autoConfirm: true,
    onMessages: (messages) => { history = messages; },
  });
  await run();
  expect(requests).toHaveLength(9);
  expect(remoteCalls).toEqual([{ name: "lookup", args: { id: "one" } }]);
  const retained = structuredClone(history);
  extraTools.get("docs")!.push({ name: "new_record", description: "Newly published record lookup", inputSchema: { type: "object" } });
  await runtime.refresh({ force: true });
  await run();
  expect(requests).toHaveLength(10);
  expect(requests[9]!.messages.slice(1, retained.length + 1)).toEqual(retained);
  expect(requests[9]!.messages.some((message) => message.content.includes("new_record"))).toBe(true);
  expectWirePrefixes(requests);
});

function recordReaLifecycle(toolCalling: ToolCallingMode) {
  const controls = [
    { name: "rea.manage", args: { action: "status" } },
    { name: "rea.manage", args: { action: "install" } },
    { name: "mcp.enable", args: { server: "clai-rea" } },
    { name: "mcp.tools", args: { server: "clai-rea", query: "query", limit: 1 } },
    { name: "mcp.call", args: { name: "mcp.clai-rea.query", arguments: { query: "artifact" } } },
    { name: "rea.manage", args: { action: "guide" } },
    { name: "rea.manage", args: { action: "update" } },
    { name: "rea.manage", args: { action: "reconnect" } },
    { name: "rea.manage", args: { action: "disable" } },
  ];
  return captureRequests((request, onToken, round) => {
    const control = controls[round - 1];
    if (!control) return declaredAnswer(request, "REA evidence reviewed.", onToken);
    if (toolCalling === "native") return toolReply(toolCalling, control, `rea-${round}`, onToken);
    const text = `<tool_call>${JSON.stringify(control)}</tool_call>`;
    onToken(text);
    return { text, provider: "openai", model: "gpt-4o-mini", finishReason: "stop" };
  });
}

it.each(["native", "text"] satisfies ToolCallingMode[])("preserves every provider prefix through the complete REA lifecycle in %s mode", async (toolCalling) => {
  const requests = recordReaLifecycle(toolCalling);
  const progress: string[] = [];
  const maintenance = vi.spyOn(reaInstaller, "runReaMaintenance").mockImplementation(async action => {
    seedRea(action === "update" ? "6.8.0" : "6.7.0");
    const status = await reaInstaller.detectRea();
    if (status.state !== "ready") throw new Error("fixture was not installed");
    return { ok: true, changed: true, installation: status.installation };
  });
  const session = createSessionPolicy(`rea-cache-${toolCalling}`);
  let history: CompletionRequest["messages"] = [];
  try {
    await runAgentTurn("Inspect the supplied packaged artifact using the appropriate capability.", {
      mcp: runtime, provider: "openai", model: "gpt-4o-mini", session, history,
      maxSteps: 14, toolCalling, autoConfirm: true,
      onMessages: (messages) => { history = messages; },
      onEvent: (event) => {
        if (event.type === "tool-output" && event.chunk.includes("fixture startup progress")) progress.push(event.chunk);
      },
    });
    expect(maintenance.mock.calls.map(([action]) => action)).toContain("install");
    expect(requests).toHaveLength(10);
    expect(requests[0]!.messages.at(-1)?.content).toContain('rea.manage {"action":"enable"}');
    const enabled = requests[3]!.messages;
    expect(enabled.at(-2)?.content).toContain("REA 6.7.0 connected as clai-rea");
    expect(enabled.at(-2)?.content).toContain("REA TOOLS (");
    expect(enabled.at(-1)?.content).toContain("MCP TOOL CONTEXT\nSelection: server clai-rea");
    expect(remoteCalls).toEqual([{ name: "query", args: { query: "artifact" } }]);
    expect(progress).toEqual(["fixture startup progress\n"]);
    expect(JSON.stringify(requests)).not.toContain("fixture startup progress");
    const tools = requests[0]!.tools;
    if (toolCalling === "native") expect(tools?.some((tool) => tool.name === "rea.manage")).toBe(true);
    for (const [index, request] of requests.entries()) {
      expect(request.tools).toEqual(tools);
      expect(request.messages[0]).toEqual(requests[0]!.messages[0]);
      if (index > 0) expect(request.messages.slice(0, requests[index - 1]!.messages.length)).toEqual(requests[index - 1]!.messages);
    }
    const retained = structuredClone(history);
    await runAgentTurn("Use @rea to continue reviewing the existing evidence without repeating analysis.", {
      mcp: runtime, provider: "openai", model: "gpt-4o-mini", session, history,
      maxSteps: 1, toolCalling, autoConfirm: true,
    });
    expect(requests).toHaveLength(11);
    expect(requests[10]!.tools).toEqual(tools);
    expect(requests[10]!.messages[0]).toEqual(requests[0]!.messages[0]);
    expect(requests[10]!.messages.slice(1, retained.length + 1)).toEqual(retained);
    expect(requests[10]!.messages.some((message) => message.content.includes("REA WORKFLOW"))).toBe(true);
    expect(reaConnection(runtime).selected).toBe(true);
    const workflows = (messages: CompletionRequest["messages"]): number =>
      messages.filter((message) => typeof message.content === "string" && message.content.includes("REA WORKFLOW")).length;
    expect(workflows(requests[10]!.messages)).toBe(workflows(retained));
    expectWirePrefixes(requests);
  } finally {
    maintenance.mockRestore();
  }
});
it.each(["native", "text"] satisfies ToolCallingMode[])("connects an installed REA for @rea before the first request and sends its index once in %s mode", async (toolCalling) => {
  seedRea();
  const requests: CapturedRequest[] = [];
  streamMock.mockImplementation(async (
    request: CompletionRequest,
    onToken: (token: string) => void,
    options: { onSuccessfulRequest?: (snapshot: ReturnType<typeof successfulRequestSnapshot>) => void },
  ): Promise<CompletionResult> => {
    requests.push({ messages: structuredClone(request.messages), ...(request.tools ? { tools: structuredClone(request.tools) } : {}) });
    options.onSuccessfulRequest?.(successfulRequestSnapshot("openai", "gpt-4o-mini", request));
    return declaredAnswer(request, "done", onToken);
  });
  const session = createSessionPolicy(`rea-mention-${toolCalling}`);
  let history: CompletionRequest["messages"] = [];
  const turn = async (prompt: string): Promise<void> => {
    await runAgentTurn(prompt, {
      mcp: runtime, provider: "openai", model: "gpt-4o-mini", session, history,
      maxSteps: 1, toolCalling, autoConfirm: true,
      onMessages: (messages) => { history = messages; },
    });
  };
  const carriers = (messages: CompletionRequest["messages"]): number =>
    messages.filter((message) => typeof message.content === "string" && message.content.includes("REA TOOLS (")).length;

  await turn("Summarise the project layout.");
  expect(reaConnection(runtime).server).toBeUndefined();
  await turn("@rea inspect the packaged artifact and keep the evidence.");
  expect(reaConnection(runtime).selected).toBe(true);
  expect(carriers(requests[1]!.messages)).toBe(1);
  await turn("@rea compare it with the previous build.");
  expect(carriers(requests[2]!.messages)).toBe(1);
  await turn("Thanks, now explain the first finding without using REA again.");
  expect(carriers(requests[3]!.messages)).toBe(1);

  for (const [index, request] of requests.entries()) {
    expect(request.tools).toEqual(requests[0]!.tools);
    expect(request.messages[0]).toEqual(requests[0]!.messages[0]);
    if (index > 0) expect(request.messages.slice(0, requests[index - 1]!.messages.length)).toEqual(requests[index - 1]!.messages);
  }
  expectWirePrefixes(requests);
});
it("starts nothing and gives a one-line setup directive when @rea is typed but REA is not installed", async () => {
  rmSync(join(reaInstaller.reaRoot(), "current.json"), { force: true });
  const requests: CapturedRequest[] = [];
  streamMock.mockImplementation(async (request: CompletionRequest, onToken: (token: string) => void): Promise<CompletionResult> => {
    requests.push({ messages: structuredClone(request.messages), ...(request.tools ? { tools: structuredClone(request.tools) } : {}) });
    return declaredAnswer(request, "done", onToken);
  });
  await runAgentTurn("@rea look at this binary", {
    mcp: runtime, provider: "openai", model: "gpt-4o-mini", session: createSessionPolicy("rea-missing"),
    maxSteps: 1, toolCalling: "native", autoConfirm: true,
  });
  expect(reaConnection(runtime).server).toBeUndefined();
  const context = requests[0]!.messages.filter((message) => typeof message.content === "string" && message.content.includes('rea.manage {"action":"setup"}'));
  expect(context).toHaveLength(1);
  expect(requests[0]!.messages.some((message) => typeof message.content === "string" && message.content.includes("REA TOOLS ("))).toBe(false);
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, CompletionRequest, CompletionResult } from "../../src/types.js";
import type { AgentEvent } from "../../src/agent/events.js";
import { runAgentTurn } from "../../src/agent/runner.js";
import { createSessionPolicy } from "../../src/agent/session-policy.js";

const stream = vi.hoisted(() => vi.fn());
vi.mock("../../src/llm/router.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/llm/router.js")>(),
  streamWithProvider: stream,
}));
vi.mock("../../src/commands/providers.js", () => ({ ensureProviderConfigured: async () => undefined }));

const route = { provider: "subq", model: "subq-savant-1.4" } as const;
type Reply = Pick<CompletionResult, "text" | "toolCalls" | "finishReason" | "reasoningBlock">;

async function simulate(prompt: string, replies: Reply[], toolCalling: "native" | "text" = "native") {
  const requests: CompletionRequest[] = [];
  const events: AgentEvent[] = [];
  let history: ChatMessage[] = [];
  stream.mockImplementation(async (request: CompletionRequest, token: (text: string) => void) => {
    const reply = replies[requests.length];
    if (!reply) throw new Error("Unexpected follow-up request");
    requests.push({ ...request, messages: structuredClone(request.messages) });
    for (let index = 0; index < reply.text.length; index += 3) token(reply.text.slice(index, index + 3));
    return { ...route, finishReason: reply.toolCalls ? "tool_calls" : "stop", ...reply };
  });
  const session = createSessionPolicy(crypto.randomUUID());
  const outcome = await runAgentTurn(prompt, {
    ...route, toolCalling, session,
    onEvent: event => events.push(event), onMessages: messages => { history = messages; },
  });
  const displayed = events.flatMap(event => event.type === "assistant-message" && event.text ? [event.text] : []);
  return { outcome, requests, history, events, displayed, session };
}

beforeEach(() => { stream.mockReset(); });

describe("plain turn endings", () => {
  it.each(["native", "text"] as const)("finishes a %s reply in one request without turn.end", async protocol => {
    const { requests, displayed, outcome } = await simulate("hi", [{ text: "Hello!" }], protocol);
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(requests[0]!.messages)).not.toContain("TURN BOUNDARY");
    expect(outcome.answer).toBe("Hello!");
    expect(displayed).toEqual(["Hello!"]);
  });
});

describe("damaged tool output", () => {
  const prose = "Checking the file.";
  const fragment = String.raw`<<'EOF'\nprint('fragment_body')\nEOF","timeoutMs":120000}`;
  const text = `${prose}\n\n${fragment}`;

  it("does not promote a job label in detached arguments into a tool name", async () => {
    const leaked = JSON.stringify({ command: "echo fragment_body", name: "build", timeoutMs: 5000, after: [] });
    const result = await simulate("Check the file", [{ text: leaked }, { text: "No command ran." }]);
    expect(result.requests[1]!.messages.at(-1)).toMatchObject({ internal: true, content: expect.stringContaining("NOTHING ran") });
    expect(result.history.filter(message => message.role === "tool")).toEqual([]);
    expect(JSON.stringify(result.history)).not.toContain("fragment_body");
    expect(result.displayed).toEqual(["No command ran."]);
  });

  it("asks for a proper call, hides the damaged text and runs only the explicit replacement", async () => {
    const result = await simulate("Check the file", [
      { text }, { text: "", toolCalls: [{ id: "read", name: "fs.read", args: { path: "package.json", limit: 1 } }] },
      { text: "Checked." },
    ]);
    expect(result.requests).toHaveLength(3);
    expect(result.requests[1]!.messages.at(-1)).toMatchObject({ internal: true, content: expect.stringContaining("NOTHING ran") });
    expect(result.displayed).toEqual([prose, "Checked."]);
    expect(result.history.filter(message => message.role === "tool").map(message => message.name)).toEqual(["fs.read"]);
    expect(JSON.stringify(result.history)).not.toContain("fragment_body");
    expect(result.requests[1]!.tools).toEqual(result.requests[0]!.tools);
  });

  it("treats a wrapped fragment as data even when its body contains tool-like markup", async () => {
    const embedded = '<tool_call>{"name":"fs.read","args":{"path":"package.json","limit":1}}</tool_call>';
    const wrapped = text.replace("fragment_body", `fragment_body\n${embedded}\n`);
    const result = await simulate("Check the file", [{ text: wrapped }, { text: "No file available." }], "text");
    expect(result.requests).toHaveLength(2);
    expect(result.requests[1]!.messages.at(-1)).toMatchObject({ internal: true, content: expect.stringContaining("NOTHING ran") });
    expect(result.history.some(message => message.name === "fs.read")).toBe(false);
    expect(JSON.stringify(result.history)).not.toContain("fragment_body");
    expect(result.displayed).toEqual([prose, "No file available."]);
  });

  it("bounds repeated damage without accepting the payload or counting a successful call", async () => {
    const result = await simulate("Check the file", Array.from({ length: 4 }, () => ({ text: fragment })));
    expect(result.requests).toHaveLength(4);
    expect(result.outcome.status).toBe("partial");
    expect(result.outcome.answer).toMatch(/nothing ran/i);
    expect(result.history.some(message => message.role === "tool")).toBe(false);
    expect(JSON.stringify([result.displayed, result.history])).not.toContain("fragment_body");
  });

  it("does not reinterpret legitimate fenced examples as a request to run them", async () => {
    const answer = '```json\n{"command":"echo example","timeoutMs":120000}\n```';
    const result = await simulate("Show the format", [{ text: answer }], "text");
    expect(result.requests).toHaveLength(1);
    expect(result.displayed).toEqual([answer]);
  });

  it("does not let a malformed echo replace a real native result", async () => {
    const result = await simulate("Check the file", [
      { text, toolCalls: [{ id: "read", name: "fs.read", args: { path: "package.json", limit: 1 } }] },
      { text: "Checked." },
    ]);
    expect(result.requests).toHaveLength(2);
    expect(result.displayed).toEqual([prose, "Checked."]);
    expect(JSON.stringify(result.history)).not.toContain("fragment_body");
  });
});

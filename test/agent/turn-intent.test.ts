import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, CompletionRequest, CompletionResult } from "../../src/types.js";
import type { AgentEvent } from "../../src/agent/events.js";
import { runAgentTurn } from "../../src/agent/runner.js";
import { loadOutcomeState } from "../../src/agent/outcomes.js";
import { createSessionPolicy } from "../../src/agent/session-policy.js";
import { TURN_END_CHECK_MESSAGE } from "../../src/agent/turn/turn-completion.js";

const stream = vi.hoisted(() => vi.fn());
vi.mock("../../src/llm/router.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/llm/router.js")>(),
  streamWithProvider: stream,
}));
vi.mock("../../src/commands/providers.js", () => ({ ensureProviderConfigured: async () => undefined }));

const route = { provider: "subq", model: "subq-savant-1.4" } as const;
type Reply = Pick<CompletionResult, "text" | "toolCalls" | "finishReason" | "reasoningBlock">;
const end = (reason: string, answer?: string): Reply => ({
  text: "", toolCalls: [{ name: "turn.end", id: "end", args: { reason, ...(answer ? { answer } : {}) } }],
});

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

describe("intentional turn boundaries", () => {
  it.each(["native", "text"] as const)("puts the %s ending rule next to the latest greeting, not in another round", async protocol => {
    const reply = protocol === "native" ? end("answered", "Hello!") : {
      text: 'Hello!\n```tool\n{"name":"turn.end","args":{"reason":"answered"}}\n```',
    };
    const { requests, displayed, outcome } = await simulate("hi", [reply], protocol);
    expect(requests).toHaveLength(1);
    const messages = requests[0]!.messages;
    const tail = messages.slice(messages.findIndex(message => message.role === "user") + 1);
    const cue = tail.map(message => message.content).join("\n").split("TURN BOUNDARY: ").at(1);
    expect(cue).toMatch(/turn\.end.*same response/);
    expect(cue).toContain("greetings");
    expect(cue).toContain(protocol === "native" ? "answer" : "tool block");
    expect(outcome.turnEndReason).toBe("answered");
    expect(displayed).toEqual(["Hello!"]);
  });

  it.each([
    ["Hi", "Hello!", "answered"],
    ["What is a security audit?", "A review of controls and supporting evidence.", "answered"],
    ["Build the editor", "I need your approval before I continue.", "needs_user_input"],
    ["List the files", "The directory is unavailable.", "blocked"],
    ["Update me and pause", "Review is in progress.", "paused"],
  ])("checks the model's intent once, independent of the wording of %s", async (prompt, text, reason) => {
    const { outcome, requests, events, displayed } = await simulate(prompt, [{ text }, end(reason)]);
    expect(requests).toHaveLength(2);
    const [first, second] = requests;
    expect(second!.tools).toEqual(first!.tools);
    expect(second!.messages.slice(0, first!.messages.length)).toEqual(first!.messages);
    expect(second!.messages.at(-2)).toMatchObject({ role: "assistant", content: text });
    expect(second!.messages.at(-1)).toMatchObject({ role: "user", content: TURN_END_CHECK_MESSAGE, internal: true });
    expect(outcome.answer).toBe(text);
    expect(displayed).toEqual([text]);
    expect(events.filter(event => event.type === "notice" && /resume manually/i.test(event.text))).toEqual([]);
  });

  it.each(["needs_user_input", "blocked", "paused"])('accepts an explicit %s without a check or claiming completion', async reason => {
    const text = "Please complete the sign-in in your browser. I'll wait here.";
    const result = await simulate("Help me with setup.", [end(reason, text)]);
    expect(result.requests).toHaveLength(1);
    expect(result.displayed).toEqual([text]);
    expect(result.outcome.turnEndReason).toBe(reason);
    expect(result.outcome.status).toBe(reason === "paused" ? "partial" : "blocked");
    const saved = await loadOutcomeState(result.session.sessionId);
    expect(saved?.outcome.status).toBe(result.outcome.status);
    expect(saved?.evidence.some(record => record.source.tool === "assistant.final")).toBe(false);
  });
});

describe("turn declaration and confirmation", () => {
  it.each([
    ["native", { ...end("paused"), text: "Waiting for approval." }],
    ["text", { text: 'Waiting for approval.\n```tool\n{"name":"turn.end","args":{"reason":"paused"}}\n```' }],
    ["text", { text: 'Waiting for approval.\n<turn_end reason="paused" />' }],
  ] as const)("sends the reply and declaration in one %s response %#", async (protocol, reply) => {
    const result = await simulate("Give me a progress update.", [reply], protocol);
    expect(result.requests).toHaveLength(1);
    expect(result.outcome).toMatchObject({ answer: "Waiting for approval.", turnEndReason: "paused" });
    expect(result.displayed).toEqual(["Waiting for approval."]);
    expect(result.history.some(message => message.content === TURN_END_CHECK_MESSAGE)).toBe(false);
  });

  it.each([
    ["text", { text: '<turn_end reason="needs_user_input" />' }],
    ["text", { text: '```tool\n{"name":"turn.end","args":{"reason":"needs_user_input"}}\n```' }],
    ["native", end("needs_user_input", "Should I include hidden files?")],
    ["native", { ...end("needs_user_input"), text: "Should I include hidden files?" }],
    ["text", { text: 'Should I include hidden files?\n```tool\n{"name":"turn.end","args":{"reason":"needs_user_input"}}\n```' }],
    ["native", { text: "Should I include hidden files?" }],
  ] as const)("reuses the original reply once for %s confirmation %#", async (protocol, reply) => {
    const text = "Should I include hidden files?";
    const { outcome, requests, displayed, history } = await simulate("List the files", [{ text }, reply], protocol);
    expect(requests).toHaveLength(2);
    expect(outcome.answer).toBe(text);
    expect(displayed).toEqual([text]);
    expect(history.filter(message => message.role === "assistant" && message.content === text)).toHaveLength(1);
  });

  it("can continue through a real call and check a new reply without reusing the old one", async () => {
    const first = "Starting.";
    const second = "I need a filename.";
    const result = await simulate("Read the selected file", [
      { text: first }, { text: "", toolCalls: [{ id: "read", name: "fs.read", args: { path: "package.json", limit: 1 } }] },
      { text: second }, end("needs_user_input"),
    ]);
    expect(result.requests).toHaveLength(4);
    expect(result.history.filter(message => message.content === TURN_END_CHECK_MESSAGE)).toHaveLength(2);
    expect(result.outcome.answer).toBe(second);
    expect(result.displayed).toEqual([first, second]);
  });
});

describe("damaged tool output", () => {
  const prose = "Checking the file.";
  const fragment = String.raw`<<'EOF'\nprint('fragment_body')\nEOF","timeoutMs":120000}`;
  const text = `${prose}\n\n${fragment}`;

  it("does not promote a job label in detached arguments into a tool name", async () => {
    const leaked = JSON.stringify({ command: "echo fragment_body", name: "build", timeoutMs: 5000, after: [] });
    const result = await simulate("Check the file", [{ text: leaked }, end("blocked", "No command ran.")]);
    expect(result.requests[1]!.messages.at(-1)).toMatchObject({ internal: true, content: expect.stringContaining("NOTHING ran") });
    expect(result.history.filter(message => message.role === "tool").map(m => m.name)).toEqual(["turn.end"]);
    expect(JSON.stringify(result.history)).not.toContain("fragment_body");
    expect(result.displayed).toEqual(["No command ran."]);
  });

  it("asks for a proper call, hides the damaged text and runs only the explicit replacement", async () => {
    const result = await simulate("Check the file", [
      { text }, { text: "", toolCalls: [{ id: "read", name: "fs.read", args: { path: "package.json", limit: 1 } }] },
      end("completed", "Checked."),
    ]);
    expect(result.requests).toHaveLength(3);
    expect(result.requests[1]!.messages.at(-1)).toMatchObject({ internal: true, content: expect.stringContaining("NOTHING ran") });
    expect(result.displayed).toEqual([prose, "Checked."]);
    expect(result.history.filter(message => message.role === "tool").map(message => message.name)).toEqual(["fs.read", "turn.end"]);
    expect(JSON.stringify(result.history)).not.toContain("fragment_body");
    expect(result.requests[1]!.tools).toEqual(result.requests[0]!.tools);
  });

  it("does not misclassify a damaged call after an intent check as a final answer", async () => {
    const result = await simulate("Review this", [{ text: "Starting." }, { text }, end("blocked", "No file available.")]);
    expect(result.requests).toHaveLength(3);
    expect(result.outcome.answer).toBe("No file available.");
    expect(result.displayed.join(" ")).not.toContain("fragment_body");
  });

  it("treats a wrapped fragment as data even when its body contains tool-like markup", async () => {
    const embedded = '<tool_call>{"name":"fs.read","args":{"path":"package.json","limit":1}}</tool_call>';
    const wrapped = text.replace("fragment_body", `fragment_body\n${embedded}\n`);
    const result = await simulate("Check the file", [{ text: wrapped }, end("blocked", "No file available.")], "text");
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
    const result = await simulate("Show the format", [{ text: answer + '\n<turn_end reason="answered" />' }], "text");
    expect(result.requests).toHaveLength(1);
    expect(result.displayed).toEqual([answer]);
  });

  it("does not let a malformed echo replace a real native result", async () => {
    const result = await simulate("Check the file", [
      { text, toolCalls: [{ id: "read", name: "fs.read", args: { path: "package.json", limit: 1 } }] },
      end("completed", "Checked."),
    ]);
    expect(result.requests).toHaveLength(2);
    expect(result.displayed).toEqual([prose, "Checked."]);
    expect(JSON.stringify(result.history)).not.toContain("fragment_body");
  });
});

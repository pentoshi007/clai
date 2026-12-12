import { afterEach, describe, expect, it, vi } from "vitest";
import { declaredAnswer } from "../helpers/declared-answer.js";
import type { AgentEvent } from "../../src/agent/events.js";
import { runAgentTurn } from "../../src/agent/runner.js";
import { createSessionPolicy } from "../../src/agent/session-policy.js";
import type { SubagentManager as SubagentManagerType } from "../../src/agent/subagents/manager.js";
import type { SteerBatch, SteerEntry, SteerInbox } from "../../src/agent/turn/steering.js";
import type { ChatMessage, CompletionRequest, CompletionResult } from "../../src/types.js";

const stream = vi.hoisted(() => vi.fn());
const runTool = vi.hoisted(() => vi.fn());

vi.mock("../../src/llm/router.js", async (importActual) => ({
  ...await importActual<typeof import("../../src/llm/router.js")>(),
  streamWithProvider: (request: CompletionRequest, onToken: (text: string) => void) =>
    stream(request, onToken),
}));

vi.mock("../../src/tools/registry.js", async (importActual) => ({
  ...await importActual<typeof import("../../src/tools/registry.js")>(),
  runToolCall: (call: unknown, options: unknown) => runTool(call, options),
}));

vi.mock("../../src/commands/providers.js", async (importActual) => ({
  ...await importActual<typeof import("../../src/commands/providers.js")>(),
  ensureProviderConfigured: async () => undefined,
}));

vi.mock("../../src/agent/confirm-port.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/agent/confirm-port.js")>();
  return {
    ...actual,
    stdioConfirmPort: {
      confirmTool: async () => true,
      confirmPlan: async () => true,
      confirmMany: async (items: Array<{ id: string }>) =>
        Object.fromEntries(items.map((item) => [item.id, true])),
    },
  };
});

class ManualSteerInbox implements SteerInbox {
  private pendingEntries: SteerEntry[] = [];
  private readonly listeners = new Set<() => void>();
  private nextId = 0;
  readonly settled: number[][] = [];
  readonly released: number[][] = [];

  get waiting(): readonly SteerEntry[] {
    return this.pendingEntries;
  }

  add(text: string, displayPrompt?: string): number {
    this.nextId += 1;
    const entry: SteerEntry = {
      id: this.nextId,
      text,
      ...(displayPrompt !== undefined ? { displayPrompt } : {}),
    };
    this.pendingEntries.push(entry);
    for (const listener of [...this.listeners]) listener();
    return entry.id;
  }

  pending(): boolean {
    return this.pendingEntries.length > 0;
  }

  claim(): SteerBatch | undefined {
    const claimed = this.pendingEntries;
    if (!claimed.length) return undefined;
    this.pendingEntries = [];
    return {
      entries: claimed,
      keepQueued: () => { throw new Error("Unexpected turn-only input in text steering test"); },
      settle: () => {
        this.settled.push(claimed.map((entry) => entry.id));
      },
      release: () => {
        this.released.push(claimed.map((entry) => entry.id));
        this.pendingEntries = [...claimed, ...this.pendingEntries];
      },
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

const ROUTE = { provider: "openai" as const, model: "gpt-4o-mini" };
const PROMPT = "summarize the change";
const managers: SubagentManagerType[] = [];

function reply(text: string) {
  return async (_request: CompletionRequest, onToken: (text: string) => void): Promise<CompletionResult> => {
    onToken(text);
    return { text, provider: ROUTE.provider, model: ROUTE.model, finishReason: "stop" };
  };
}

function toolFence(name: string, args: Record<string, unknown>): string {
  return `\`\`\`tool\n${JSON.stringify({ name, args })}\n\`\`\``;
}

async function run(input: {
  inbox: ManualSteerInbox;
  onEvent?: (event: AgentEvent) => void;
  maxSteps?: number;
  sink?: (messages: ChatMessage[]) => void;
}): Promise<{ events: AgentEvent[]; messages: ChatMessage[]; outcome: string }> {
  const events: AgentEvent[] = [];
  let messages: ChatMessage[] = [];
  const outcome = await runAgentTurn(PROMPT, {
    ...ROUTE,
    session: createSessionPolicy(`steer-loop-${Math.random()}`),
    maxSteps: input.maxSteps ?? 5,
    steering: input.inbox,
    onEvent: (event) => {
      events.push(event);
      input.onEvent?.(event);
    },
    onMessages: (next) => {
      messages = next;
      input.sink?.(next);
    },
  });
  return { events, messages, outcome: outcome.answer };
}

afterEach(() => {
  for (const manager of managers.splice(0)) manager.dispose();
  stream.mockReset();
  runTool.mockReset();
});

describe("mid-turn steering delivery", () => {
  it("continues the same turn after a text-only final and delivers the steer in the next request", async () => {
    const inbox = new ManualSteerInbox();
    stream.mockImplementationOnce(async (request, onToken) => {
      expect(request.messages.some((message) => message.content === "also check the tests")).toBe(false);
      inbox.add("also check the tests");
      const text = "First summary.";
      onToken(text);
      return { text, ...ROUTE };
    });
    stream.mockImplementationOnce((request, onToken) => declaredAnswer(request, "Second summary.", onToken));

    const result = await run({ inbox });

    expect(stream).toHaveBeenCalledTimes(2);
    const second = stream.mock.calls[1]![0];
    expect(second.messages.at(-1)).toMatchObject({ role: "user", content: "also check the tests" });
    expect(second.messages.map((message) => message.role).slice(0, 2)).toEqual(["system", "user"]);
    expect(inbox.settled).toEqual([[1]]);
    expect(inbox.waiting).toEqual([]);
    expect(result.events.filter((event) => event.type === "user-steer")).toEqual([
      { type: "user-steer", text: "also check the tests" },
    ]);
    const steeredIndex = result.messages.findIndex((message) =>
      message.role === "user" && message.content === "also check the tests");
    const firstAnswerIndex = result.messages.findIndex((message) =>
      message.role === "assistant" && message.content.includes("First summary."));
    expect(firstAnswerIndex).toBeGreaterThanOrEqual(0);
    expect(steeredIndex).toBeGreaterThan(firstAnswerIndex);
    expect(result.outcome).toContain("Second summary.");
  });

  it("continues after a declared turn end and requires an answer to the new prompt", async () => {
    const route = { provider: "meta" as const, model: "muse-spark-1.2" };
    const inbox = new ManualSteerInbox();
    const reports = ["First answer.", "", "Updated answer."];
    const inputs: ChatMessage[][] = [];
    stream.mockImplementation(async (request: CompletionRequest, onToken: (text: string) => void) => {
      inputs.push(request.messages.slice());
      if (inputs.length === 1) inbox.add("include the tradeoff");
      const text = reports[inputs.length - 1];
      if (text === undefined) throw new Error("Unexpected generation");
      onToken(text);
      return { ...route, text, toolCalls: [{ id: `end-${inputs.length}`, name: "turn.end", args: { reason: "completed" } }] };
    });
    const outcome = await runAgentTurn(PROMPT, {
      ...route, session: createSessionPolicy("steer-declared-final"), maxSteps: 6, steering: inbox, onEvent: () => {},
    });
    expect(inputs[1]?.at(-1)).toMatchObject({ role: "user", content: "include the tradeoff" });
    expect(inputs[1]?.some(m => m.role === "tool" && m.toolCallId === "end-1")).toBe(true);
    expect(inputs[2]?.at(-1)?.content).toContain("Write your final message");
    expect(outcome.answer).toBe("Updated answer.");
    expect(inbox.settled).toEqual([[1]]);
  });

  it("appends a steer arriving during tool work after the tool result group", async () => {
    const inbox = new ManualSteerInbox();
    let added = false;
    const observed: ChatMessage[][] = [];
    stream.mockImplementationOnce(async (request, onToken) => {
      observed.push([...request.messages]);
      const text = `reading\n${toolFence("fs.read", { path: "docs/example.md" })}`;
      onToken(text);
      return { text, provider: ROUTE.provider, model: ROUTE.model };
    });
    stream.mockImplementationOnce(async (request, onToken) => {
      observed.push([...request.messages]);
      return declaredAnswer(request, "Read the file and continued.", onToken);
    });
    runTool.mockResolvedValue({ ok: true, output: "file body" });

    const result = await run({
      inbox,
      maxSteps: 5,
      onEvent: (event) => {
        if (event.type !== "tool-result" || added) return;
        added = true;
        inbox.add("now check the caller");
      },
    });

    expect(added).toBe(true);
    expect(stream).toHaveBeenCalledTimes(2);
    const first = observed[0]!;
    const second = observed[1]!;
    expect(first.some((message) => message.content.includes("now check the caller"))).toBe(false);
    expect(second.at(-1)).toMatchObject({ role: "user", content: "now check the caller" });
    const toolResultIndex = second.findIndex((message) => message.content.includes("file body"));
    expect(toolResultIndex).toBeGreaterThanOrEqual(0);
    expect(toolResultIndex).toBeLessThan(second.length - 1);
    expect(stream.mock.calls[1]![0].tools?.length ?? 0).toBeGreaterThan(0);
    expect(second[0]?.role).toBe("system");
    expect(result.outcome).toContain("Read the file and continued.");
  });

  it("delivers a batch of arrivals in order and only acknowledges the frozen ids once", async () => {
    const inbox = new ManualSteerInbox();
    stream.mockImplementationOnce(reply(`reading\n${toolFence("fs.read", { path: "docs/example.md" })}`));
    stream.mockImplementationOnce(async (request, onToken) => {
      expect(request.messages.slice(-2).map((message) => message.content))
        .toEqual(["first steer", "second steer"]);
      inbox.add("late steer");
      onToken("Answered both.");
      return { text: "Answered both.", ...ROUTE };
    });
    stream.mockImplementationOnce((request, onToken) => declaredAnswer(request, "Answered the late steer too.", onToken));
    runTool.mockResolvedValue({ ok: true, output: "file body" });

    await run({
      inbox,
      maxSteps: 6,
      onEvent: (event) => {
        if (event.type !== "tool-result") return;
        if (inbox.waiting.length || inbox.settled.length) return;
        inbox.add("first steer");
        inbox.add("second steer");
      },
    });

    expect(stream).toHaveBeenCalledTimes(3);
    expect(stream.mock.calls[2]![0].messages.at(-1)).toMatchObject({ role: "user", content: "late steer" });
    expect(inbox.settled).toEqual([[1, 2], [3]]);
  });

  it("keeps an unaccepted steer out of committed history and available when the provider fails", async () => {
    const inbox = new ManualSteerInbox();
    const committed: ChatMessage[][] = [];
    const events: AgentEvent[] = [];
    let staged = false;
    stream.mockImplementation(async (_request, onToken) => {
      if (!staged) {
        staged = true;
        inbox.add("never delivered");
      }
      onToken("partial");
      throw new Error("provider connection reset");
    });

    await expect(run({
      inbox,
      maxSteps: 3,
      onEvent: (event) => events.push(event),
      sink: (messages) => committed.push(messages),
    })).rejects.toThrow("provider connection reset");

    expect(inbox.settled).toEqual([]);
    expect(inbox.waiting.map((entry) => entry.text)).toEqual(["never delivered"]);
    expect(events.some((event) => event.type === "user-steer")).toBe(false);
    expect(committed.length).toBeGreaterThan(0);
    expect(committed.some((messages) =>
      messages.some((message) => message.content.includes("never delivered")))).toBe(false);
  });

  it("wakes the delegated-work wait for a steer without cancelling the child", async () => {
    const { SubagentManager } = await import("../../src/agent/subagents/manager.js");
    const manager = new SubagentManager("steer-wake", { worker: (input) => new Promise<string>((_resolve, reject) => {
      input.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    }) });
    managers.push(manager);
    manager.setEnabled(true);
    const run = manager.start({
      title: "Research",
      prompt: "Inspect the delegated implementation",
      provider: ROUTE.provider,
      model: ROUTE.model,
      cwd: process.cwd(),
    });
    const session = createSessionPolicy(manager.parentSessionId);
    session.subagents = manager;
    const inbox = new ManualSteerInbox();
    const observed: ChatMessage[][] = [];
    let steered = false;
    let statusWhenSteered: string | undefined;
    stream.mockImplementation(async (request, onToken) => {
      observed.push([...request.messages]);
      const text = `answer ${observed.length}`;
      onToken(text);
      return { text, ...ROUTE };
    });

    const outcome = await runAgentTurn(PROMPT, {
      ...ROUTE,
      session,
      maxSteps: 6,
      steering: inbox,
      onEvent: (event) => {
        if (event.type === "status" && event.text === "waiting for delegated work" && !steered) {
          steered = true;
          queueMicrotask(() => inbox.add("steer while waiting"));
          return;
        }
        if (event.type === "user-steer" && statusWhenSteered === undefined) {
          statusWhenSteered = manager.get(run.id)?.status;
          manager.stop(run.id);
        }
      },
    });

    expect(steered).toBe(true);
    expect(statusWhenSteered).toBe("running");
    expect(observed[2]!.at(-1)).toMatchObject({ role: "user", content: "steer while waiting" });
    expect(observed[2]!.filter((message) => message.content === "steer while waiting")).toHaveLength(1);
    expect(outcome.answer).toContain(`answer ${observed.length}`);
    expect(manager.get(run.id)?.status).toBe("stopped");
    expect(inbox.settled).toEqual([[1]]);
  });

  it("leaves the request unchanged while a generation is in flight", async () => {
    const inbox = new ManualSteerInbox();
    const observed: string[][] = [];
    stream.mockImplementation(async (request, onToken) => {
      observed.push(request.messages.map((message) => message.content));
      const text = `answer ${observed.length}`;
      if (observed.length === 1) inbox.add("steer after the first stream");
      return declaredAnswer(request, text, onToken);
    });

    await run({ inbox });

    expect(observed).toHaveLength(2);
    expect(observed[0]!.some((content) => content.includes("steer after the first stream"))).toBe(false);
    expect(observed[1]!.at(-1)).toBe("steer after the first stream");
    expect(inbox.settled).toEqual([[1]]);
  });
});

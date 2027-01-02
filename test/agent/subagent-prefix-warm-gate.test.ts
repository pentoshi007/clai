import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompletionRequest, CompletionResult, ToolDefinition } from "../../src/types.js";
import type { SubagentWorkerInput } from "../../src/agent/subagents/types.js";

vi.mock("../../src/llm/router.js", () => ({ streamWithProvider: vi.fn() }));

import { streamWithProvider } from "../../src/llm/router.js";
import { PrefixWarmGate, prefixWarmKey } from "../../src/agent/subagents/provider-pacer.js";
import { streamSubagentReply } from "../../src/agent/subagents/worker-stream.js";

function probe(promise: Promise<unknown>): { settled: boolean; error?: unknown } {
  const state: { settled: boolean; error?: unknown } = { settled: false };
  promise.then(() => { state.settled = true; }, (error: unknown) => { state.settled = true; state.error = error; });
  return state;
}

function live(): AbortSignal {
  return new AbortController().signal;
}

function tool(name: string): ToolDefinition {
  return { name, description: `${name} tool`, parameters: { type: "object", properties: {} } } as ToolDefinition;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(streamWithProvider).mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("PrefixWarmGate", () => {
  it("holds the second and third request of one key until the leader streams", async () => {
    const gate = new PrefixWarmGate();
    const leader = await gate.enter("key", live());
    const second = probe(gate.enter("key", live()));
    const third = probe(gate.enter("key", live()));
    const otherKey = probe(gate.enter("other", live()));
    await vi.advanceTimersByTimeAsync(4_000);
    expect([second.settled, third.settled, otherKey.settled]).toEqual([false, false, true]);
    leader.streamed();
    await vi.advanceTimersByTimeAsync(0);
    expect([second.settled, third.settled]).toEqual([true, true]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not hold a request whose key streamed 3 minutes ago", async () => {
    const gate = new PrefixWarmGate();
    (await gate.enter("key", live())).streamed();
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    const next = probe(gate.enter("key", live()));
    await vi.advanceTimersByTimeAsync(0);
    expect(next.settled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("lets a new leader go first once the key has been cold for 4 minutes", async () => {
    const gate = new PrefixWarmGate();
    (await gate.enter("key", live())).streamed();
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    const leader = probe(gate.enter("key", live()));
    const follower = probe(gate.enter("key", live()));
    await vi.advanceTimersByTimeAsync(0);
    expect([leader.settled, follower.settled]).toEqual([true, false]);
  });

  it("releases waiting requests after maxWaitMs when the leader never streams", async () => {
    const gate = new PrefixWarmGate();
    await gate.enter("key", live());
    const short = probe(gate.enter("key", live(), 2_000));
    const standard = probe(gate.enter("key", live()));
    await vi.advanceTimersByTimeAsync(1_999);
    expect(short.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(short.settled).toBe(true);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(standard.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(standard.settled).toBe(true);
  });

  it("rejects a waiting request when its signal aborts", async () => {
    const gate = new PrefixWarmGate();
    await gate.enter("key", live());
    const controller = new AbortController();
    const follower = probe(gate.enter("key", controller.signal));
    const reason = new Error("child stopped");
    controller.abort(reason);
    await vi.advanceTimersByTimeAsync(0);
    expect(follower).toEqual({ settled: true, error: reason });
    expect(vi.getTimerCount()).toBe(0);
    await expect(gate.enter("fresh", controller.signal)).rejects.toBe(reason);
  });

  it("keys on provider, model, system text and tools only", () => {
    const system = { role: "system" as const, content: "child system prompt" };
    const base = { provider: "anthropic" as const, model: "claude", messages: [system, { role: "user" as const, content: "task A" }], tools: [tool("fs.read")] };
    const key = prefixWarmKey(base);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(prefixWarmKey({ ...base, messages: [system, { role: "user", content: "task B" }] })).toBe(key);
    expect(prefixWarmKey({ ...base, messages: [{ role: "system", content: "other system prompt" }, base.messages[1]!] })).not.toBe(key);
    expect(prefixWarmKey({ ...base, tools: [tool("fs.write")] })).not.toBe(key);
    expect(prefixWarmKey({ ...base, model: "claude-other" })).not.toBe(key);
    expect(prefixWarmKey({ ...base, provider: "openai" })).not.toBe(key);
  });
});

describe("sibling children's first requests", () => {
  let system = 0;

  function childRequest(signal = live()): CompletionRequest & { signal: AbortSignal } {
    return { provider: "anthropic", model: "claude", messages: [{ role: "system", content: `warm gate system ${system}` }, { role: "user", content: "task" }], tools: [tool("fs.read")], signal };
  }

  function reply(request: CompletionRequest & { signal: AbortSignal }) {
    const input = { run: { id: "child", provider: "anthropic", model: "claude" }, emit: vi.fn() } as unknown as SubagentWorkerInput;
    const activity = { onToken: vi.fn(), onStatus: vi.fn(), onStreamEvent: vi.fn(), finish: vi.fn(), discard: vi.fn() };
    return streamSubagentReply(request, input, [], false, {
      deadline: live(), activity: activity as never, onHistoryChange: vi.fn(), onOutput: vi.fn(), waitOutTransientErrors: false,
    });
  }

  function completion(request: CompletionRequest): CompletionResult {
    return { provider: request.provider!, model: request.model!, text: "done", finishReason: "stop" };
  }

  beforeEach(() => {
    system += 1;
  });

  it("starts the second and third child after the first child's first stream event", async () => {
    const started: number[] = [];
    vi.mocked(streamWithProvider).mockImplementation(async (request, _onToken, options) => {
      started.push(Date.now());
      if (started.length > 1) return completion(request);
      await sleep(1_000);
      (options as { onStreamEvent: (event: unknown) => void }).onStreamEvent({ type: "answer_delta", text: "Status" });
      await sleep(10_000);
      return completion(request);
    });
    const start = Date.now();
    const children = [reply(childRequest()), reply(childRequest()), reply(childRequest())];
    await vi.advanceTimersByTimeAsync(999);
    expect(started).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(started.map((at) => at - start)).toEqual([0, 1_000, 1_000]);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(Promise.all(children)).resolves.toHaveLength(3);
  });

  it("releases the siblings when the first child's request fails", async () => {
    const started: number[] = [];
    vi.mocked(streamWithProvider).mockImplementation(async (request) => {
      started.push(Date.now());
      if (started.length > 1) return completion(request);
      await sleep(1_500);
      throw new Error("provider unavailable");
    });
    const start = Date.now();
    const leader = probe(reply(childRequest()));
    const siblings = [reply(childRequest()), reply(childRequest())];
    await vi.advanceTimersByTimeAsync(1_500);
    expect(leader.error).toEqual(new Error("provider unavailable"));
    expect(started.map((at) => at - start)).toEqual([0, 1_500, 1_500]);
    await expect(Promise.all(siblings)).resolves.toHaveLength(2);
  });

  it("starts a waiting sibling after 5 s when the first child never streams", async () => {
    const started: number[] = [];
    vi.mocked(streamWithProvider).mockImplementation(async (request) => {
      started.push(Date.now());
      if (started.length === 1) await sleep(60_000);
      return completion(request);
    });
    const start = Date.now();
    const children = [reply(childRequest()), reply(childRequest())];
    await vi.advanceTimersByTimeAsync(5_000);
    expect(started.map((at) => at - start)).toEqual([0, 5_000]);
    await vi.advanceTimersByTimeAsync(55_000);
    await expect(Promise.all(children)).resolves.toHaveLength(2);
  });

  it("ends a sibling's wait when the sibling is aborted", async () => {
    vi.mocked(streamWithProvider).mockImplementation(async (request) => {
      await sleep(10_000);
      return completion(request);
    });
    const leader = reply(childRequest());
    const controller = new AbortController();
    const sibling = probe(reply(childRequest(controller.signal)));
    await vi.advanceTimersByTimeAsync(500);
    controller.abort(new Error("stopped by parent"));
    await vi.advanceTimersByTimeAsync(0);
    expect(sibling).toEqual({ settled: true, error: new Error("stopped by parent") });
    expect(streamWithProvider).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(leader).resolves.toMatchObject({ value: { text: "done" } });
  });
});

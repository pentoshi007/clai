import { describe, expect, it } from "vitest";
import { ProviderError } from "../../src/llm/http.js";
import { ProviderPacer } from "../../src/agent/subagents/provider-pacer.js";

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

describe("provider pacer", () => {
  it("caps concurrent requests per provider and releases slots", async () => {
    const pacer = new ProviderPacer({ maxConcurrent: 2 });
    const gates = [deferred<string>(), deferred<string>(), deferred<string>()];
    const runs = gates.map((gate) => pacer.run("openai", undefined, () => gate.promise));
    await Promise.resolve();
    expect(pacer.activeCount("openai")).toBe(2);
    expect(pacer.queuedCount("openai")).toBe(1);
    gates[0]!.resolve("a");
    await runs[0];
    await Promise.resolve();
    expect(pacer.activeCount("openai")).toBe(2);
    gates[1]!.resolve("b");
    gates[2]!.resolve("c");
    expect(await Promise.all(runs)).toEqual(["a", "b", "c"]);
    expect(pacer.activeCount("openai")).toBe(0);
  });

  it("exits the wait queue promptly on abort without leaking permits", async () => {
    const pacer = new ProviderPacer({ maxConcurrent: 1 });
    const gate = deferred<string>();
    const first = pacer.run("openai", undefined, () => gate.promise);
    const controller = new AbortController();
    const second = pacer.run("openai", controller.signal, () => Promise.resolve("never"));
    controller.abort(new Error("cancelled"));
    await expect(second).rejects.toThrow("cancelled");
    expect(pacer.queuedCount("openai")).toBe(0);
    gate.resolve("done");
    expect(await first).toBe("done");
    expect(pacer.activeCount("openai")).toBe(0);
  });

  it("backs off and retries retryable provider errors honoring Retry-After", async () => {
    const sleeps: number[] = [];
    const pacer = new ProviderPacer({ maxConcurrent: 1, random: () => 1, sleep: async (ms) => { sleeps.push(ms); } });
    let attempts = 0;
    const result = await pacer.run("openai", undefined, async () => {
      attempts += 1;
      if (attempts === 1) throw new ProviderError("rate limited", 429, undefined, 2);
      return "ok";
    });
    expect(result).toBe("ok");
    expect(attempts).toBe(2);
    expect(sleeps).toEqual([2000]);
    expect(pacer.backoffMs(undefined, 0)).toBe(500);
    expect(pacer.backoffMs(undefined, 1)).toBe(1000);
  });

  it("does not retry non-retryable errors", async () => {
    const pacer = new ProviderPacer({ maxConcurrent: 1, sleep: async () => undefined });
    let attempts = 0;
    await expect(pacer.run("openai", undefined, async () => {
      attempts += 1;
      throw new ProviderError("bad request", 400);
    })).rejects.toThrow("bad request");
    expect(attempts).toBe(1);
  });
});

import { describe, expect, it, vi } from "vitest";
import type { AgentPort, RunTurnHandlers, RunTurnRequest } from "../../src/app/ports/agent-port.js";
import type { PersistencePort } from "../../src/app/ports/persistence-port.js";
import { SessionController } from "../../src/app/controllers/session-controller.js";
import { createTurnOutcome, type TurnOutcome } from "../../src/agent/turn-outcome.js";
import { submitComposerPrompt } from "../../src/ui-core/composer/submit-composer-prompt.js";
import type { AppServices } from "../../src/ui-core/bootstrap/composition-root.js";
import * as router from "../../src/llm/router.js";
import { handleSetup } from "../../src/ui-core/commands/setup-commands.js";
import { handleRea } from "../../src/ui-core/commands/rea-commands.js";

const succeeded = (answer = ""): TurnOutcome =>
  createTurnOutcome({ status: "succeeded", answer, steps: 1, remainingCriteria: [] });

class NoopAgentPort implements AgentPort {
  async runTurn(_request: RunTurnRequest, handlers: RunTurnHandlers): Promise<TurnOutcome> {
    handlers.onMessages?.([]);
    return succeeded();
  }
}

class CapturingAgentPort extends NoopAgentPort {
  lastRequest: RunTurnRequest | undefined;

  override async runTurn(request: RunTurnRequest, handlers: RunTurnHandlers): Promise<TurnOutcome> {
    this.lastRequest = request;
    return super.runTurn(request, handlers);
  }
}

function fakePersistence(): PersistencePort {
  return {
    async saveSession() {},
    async loadPlan() {
      return undefined;
    },
    async savePlan() {},
    async deletePlan() {},
  };
}

function buildSession(agent: AgentPort = new NoopAgentPort()): SessionController {
  return new SessionController({
    agent,
    persistence: fakePersistence(),
    emit: () => {},
    sessionId: "sess-queue",
  });
}

describe("SessionController queued-draft management (INPUT-007)", () => {
  it("passes a provider/model session context limit to the agent and clears it", async () => {
    const agent = new CapturingAgentPort();
    const session = buildSession(agent);

    session.setContextLimitTokens(1_000_000);
    await session.submit("first");
    expect(agent.lastRequest?.contextLimitTokens).toBe(1_000_000);

    session.setContextLimitTokens(undefined);
    await session.submit("second");
    expect(agent.lastRequest?.contextLimitTokens).toBeUndefined();
  });

  it("edits a queued draft in place", () => {
    const session = buildSession();
    session.enqueue("first");
    session.enqueue("second");
    session.editQueued(0, "first (edited)");
    expect(session.queued()).toEqual(["first (edited)", "second"]);
  });

  it("ignores an edit at an out-of-range index", () => {
    const session = buildSession();
    session.enqueue("first");
    session.editQueued(5, "nope");
    expect(session.queued()).toEqual(["first"]);
  });

  it("reorders a queued draft to a later position", () => {
    const session = buildSession();
    session.enqueue("a");
    session.enqueue("b");
    session.enqueue("c");
    session.reorderQueued(0, 2);
    expect(session.queued()).toEqual(["b", "c", "a"]);
  });

  it("reorders a queued draft to an earlier position", () => {
    const session = buildSession();
    session.enqueue("a");
    session.enqueue("b");
    session.enqueue("c");
    session.reorderQueued(2, 0);
    expect(session.queued()).toEqual(["c", "a", "b"]);
  });

  it("ignores a reorder with an out-of-range index", () => {
    const session = buildSession();
    session.enqueue("a");
    session.enqueue("b");
    session.reorderQueued(0, 9);
    expect(session.queued()).toEqual(["a", "b"]);
  });

  it("ignores a reorder to the same index", () => {
    const session = buildSession();
    session.enqueue("a");
    session.enqueue("b");
    session.reorderQueued(1, 1);
    expect(session.queued()).toEqual(["a", "b"]);
  });

  it("removeQueued still removes by index after edits/reorders", () => {
    const session = buildSession();
    session.enqueue("a");
    session.enqueue("b");
    session.reorderQueued(0, 1);
    session.removeQueued(0);
    expect(session.queued()).toEqual(["a"]);
  });

  it("takeQueued removes and returns the draft for composer edit", () => {
    const session = buildSession();
    session.enqueue("alpha");
    session.enqueue("beta");
    expect(session.takeQueued(0)).toBe("alpha");
    expect(session.queued()).toEqual(["beta"]);
    expect(session.takeQueued(9)).toBeUndefined();
  });

  it("sendQueuedNow while idle submits that prompt and drains the rest", async () => {
    const session = buildSession();
    session.enqueue("first");
    session.enqueue("second");
    session.sendQueuedNow(0);
    await vi.waitFor(() => {
      expect(session.queued()).toEqual([]);
      expect(session.getState().running).toBe(false);
    });
  });

  it("drains queued prompts after natural completion", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const seen: string[] = [];
    const agent: AgentPort = {
      async runTurn(request) {
        seen.push(request.prompt);
        if (request.prompt === "active") await gate;
        return succeeded();
      },
    };
    const session = buildSession(agent);
    const running = session.submit("active");
    await vi.waitFor(() => expect(session.getState().running).toBe(true));
    session.enqueue("queued-a");
    session.enqueue("queued-b");
    release();
    await running;
    await vi.waitFor(() => {
      expect(seen).toEqual(["active", "queued-a\n\nqueued-b"]);
      expect(session.queued()).toEqual([]);
    });
  });

  it("keeps queued prompts after an ordinary abort", async () => {
    const agent: AgentPort = {
      async runTurn(_request, handlers) {
        await new Promise<void>((_resolve, reject) => {
          handlers.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          }, { once: true });
        });
        return succeeded();
      },
    };
    const session = buildSession(agent);
    const running = session.submit("active");
    await vi.waitFor(() => expect(session.getState().running).toBe(true));
    session.enqueue("queued-a");
    session.enqueue("queued-b");
    session.abort();
    expect((await running).status).toBe("aborted");
    expect(session.queued()).toEqual(["queued-a", "queued-b"]);
  });

  it("sendQueuedNow while running aborts and prioritizes that prompt", async () => {
    const seen: string[] = [];
    const agent: AgentPort = {
      async runTurn(request, handlers) {
        seen.push(request.prompt);
        if (request.prompt === "active") {
          await new Promise<void>((_resolve, reject) => {
            handlers.signal?.addEventListener("abort", () => {
              const error = new Error("aborted");
              error.name = "AbortError";
              reject(error);
            }, { once: true });
          });
        }
        return succeeded();
      },
    };
    const session = buildSession(agent);
    const running = session.submit("active");
    await vi.waitFor(() => expect(seen).toEqual(["active"]));
    session.enqueue("queued-a");
    session.enqueue("queued-b");
    session.sendQueuedNow(1);
    expect(session.queued()).toEqual(["queued-a", "queued-b"]);
    expect((await running).status).toBe("aborted");
    await vi.waitFor(() => {
      expect(seen).toEqual(["active", "queued-b", "queued-a"]);
      expect(session.queued()).toEqual([]);
    });
  });

  it("restores a promoted prompt when cancelAll wins the send-now race", async () => {
    const agent: AgentPort = {
      async runTurn(_request, handlers) {
        await new Promise<void>((_resolve, reject) => {
          handlers.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          }, { once: true });
        });
        return succeeded();
      },
    };
    const session = buildSession(agent);
    const running = session.submit("active");
    await vi.waitFor(() => expect(session.getState().running).toBe(true));
    session.enqueue("queued-a");
    session.enqueue("queued-b");
    session.sendQueuedNow(1);
    await session.cancelAll();
    expect((await running).status).toBe("aborted");
    expect(session.queued()).toEqual(["queued-a", "queued-b"]);
  });
});

function compactionServices(session: SessionController): AppServices {
  return { session } as unknown as AppServices;
}

function seedCompactableHistory(session: SessionController): void {
  session.restoreMessages([
    { role: "user", content: "first prompt" },
    { role: "assistant", content: "first reply ".repeat(400) },
    { role: "user", content: "second prompt" },
    { role: "assistant", content: "second reply" },
  ]);
}

function deferredSummary() {
  let resolve!: (value: { text: string; provider: string; model: string; finishReason: string }) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<{ text: string; provider: string; model: string; finishReason: string }>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("SessionController compaction queueing", () => {
  it("queues composer prompts during manual compaction and drains them after compaction commits", async () => {
    const seen: string[] = [];
    const notices: string[] = [];
    const agent: AgentPort = {
      async runTurn(request) {
        seen.push(request.prompt);
        return succeeded();
      },
    };
    const session = new SessionController({
      agent,
      persistence: fakePersistence(),
      emit: (event) => {
        if (event.type === "notice") notices.push(event.payload.text);
      },
      sessionId: "sess-compact-queue",
    });
    seedCompactableHistory(session);
    const summary = deferredSummary();
    const streamSpy = vi.spyOn(router, "streamWithProvider").mockImplementationOnce(() => summary.promise);
    try {
      const compacting = session.compact();
      await vi.waitFor(() => expect(streamSpy).toHaveBeenCalledTimes(1));
      expect(session.getState().compacting).toBe(true);

      await expect(session.submit("direct")).rejects.toThrow(/compaction is in progress/i);
      await submitComposerPrompt(compactionServices(session), "after-compact");
      await handleSetup(compactionServices(session), { name: "setup", args: "extra", raw: "/setup extra", source: "composer" });
      await handleRea(compactionServices(session), { name: "rea", args: "inspect app", raw: "/rea inspect app", source: "composer" });

      expect(seen).toEqual([]);
      expect(session.queued()).toHaveLength(3);
      const batch = session.queued().join("\n\n");
      expect(batch).toMatch(/^after-compact\n\n/);
      expect(await session.drain()).toEqual([]);
      await session.continueQueue();
      expect(seen).toEqual([]);

      summary.resolve({
        text: "## Active goal\nContinue work.\n## Work done\nPrior work summarized.\n## Current state and next steps\nHandle next prompt.",
        provider: "nvidia",
        model: "test-model",
        finishReason: "stop",
      });
      const result = await compacting;
      expect(result.summarized).toBe(true);
      await vi.waitFor(() => {
        expect(seen).toEqual([batch]);
        expect(session.queued()).toEqual([]);
      });
      expect(notices.some((text) => text.includes("Session context changed"))).toBe(false);
    } finally {
      streamSpy.mockRestore();
      session.dispose();
    }
  });

  it("prioritizes sendQueuedNow during manual compaction without starting early or aborting compaction", async () => {
    const seen: string[] = [];
    const notices: string[] = [];
    const session = new SessionController({
      agent: {
        async runTurn(request) {
          seen.push(request.prompt);
          return succeeded();
        },
      },
      persistence: fakePersistence(),
      emit: (event) => {
        if (event.type === "notice") notices.push(event.payload.text);
      },
      sessionId: "sess-compact-send-now",
    });
    seedCompactableHistory(session);
    const summary = deferredSummary();
    const streamSpy = vi.spyOn(router, "streamWithProvider").mockImplementationOnce(() => summary.promise);
    try {
      const compacting = session.compact();
      await vi.waitFor(() => expect(streamSpy).toHaveBeenCalledTimes(1));
      session.enqueue("queued-a");
      session.enqueue("queued-b");
      session.sendQueuedNow(1);

      expect(seen).toEqual([]);
      expect(session.getState().compacting).toBe(true);
      expect(notices.some((text) => text.includes("compaction in progress"))).toBe(true);

      summary.resolve({
        text: "## Work done\nSummarized.\n## Current state and next steps\nProceed.",
        provider: "nvidia",
        model: "test-model",
        finishReason: "stop",
      });
      expect((await compacting).summarized).toBe(true);
      await vi.waitFor(() => {
        expect(seen).toEqual(["queued-b", "queued-a"]);
        expect(session.queued()).toEqual([]);
      });
    } finally {
      streamSpy.mockRestore();
      session.dispose();
    }
  });

  it("keeps queued prompts paused when manual compaction fails or is cancelled", async () => {
    for (const outcome of ["failed", "aborted"] as const) {
      const seen: string[] = [];
      const notices: string[] = [];
      const session = new SessionController({
        agent: {
          async runTurn(request) {
            seen.push(request.prompt);
            return succeeded();
          },
        },
        persistence: fakePersistence(),
        emit: (event) => {
          if (event.type === "notice") notices.push(event.payload.text);
        },
        sessionId: `sess-compact-${outcome}`,
      });
      seedCompactableHistory(session);
      const summary = deferredSummary();
      const streamSpy = vi.spyOn(router, "streamWithProvider").mockImplementationOnce((request) => {
        request.signal?.addEventListener("abort", () => {
          const error = new Error("Aborted");
          error.name = "AbortError";
          summary.reject(error);
        }, { once: true });
        return summary.promise;
      });
      try {
        const compacting = session.compact();
        await vi.waitFor(() => expect(streamSpy).toHaveBeenCalledTimes(1));
        await submitComposerPrompt(compactionServices(session), "after-compact");
        if (outcome === "aborted") session.abort();
        else summary.reject(new Error("upstream failed"));
        await expect(compacting).rejects.toThrow();
        expect(seen).toEqual([]);
        expect(session.queued()).toEqual(["after-compact"]);
        const expected = outcome === "aborted" ? "compaction was cancelled" : "compaction failed";
        expect(notices.some((text) => text.includes(expected))).toBe(true);
      } finally {
        streamSpy.mockRestore();
        session.dispose();
      }
    }
  });

  it("runs a prompt queued during manual compaction even when the prior turn was aborted", async () => {
    const seen: string[] = [];
    const session = new SessionController({
      agent: {
        async runTurn(request, handlers) {
          seen.push(request.prompt);
          if (request.prompt === "aborted-turn") {
            await new Promise<void>((_resolve, reject) => {
              handlers.signal?.addEventListener("abort", () => {
                const error = new Error("aborted");
                error.name = "AbortError";
                reject(error);
              }, { once: true });
            });
          }
          return succeeded();
        },
      },
      persistence: fakePersistence(),
      emit: () => {},
      sessionId: "sess-compact-after-abort",
    });
    const aborted = session.submit("aborted-turn");
    await vi.waitFor(() => expect(seen).toEqual(["aborted-turn"]));
    session.abort();
    expect((await aborted).status).toBe("aborted");
    seedCompactableHistory(session);
    const summary = deferredSummary();
    const streamSpy = vi.spyOn(router, "streamWithProvider").mockImplementationOnce(() => summary.promise);
    try {
      const compacting = session.compact();
      await vi.waitFor(() => expect(streamSpy).toHaveBeenCalledTimes(1));
      await submitComposerPrompt(compactionServices(session), "fresh-after-compact");
      summary.resolve({
        text: "## Work done\nSummarized.\n## Current state and next steps\nContinue.",
        provider: "nvidia",
        model: "test-model",
        finishReason: "stop",
      });
      await compacting;
      await vi.waitFor(() => {
        expect(seen).toEqual(["aborted-turn", "fresh-after-compact"]);
        expect(session.queued()).toEqual([]);
      });
    } finally {
      streamSpy.mockRestore();
      session.dispose();
    }
  });

  it("keeps old paused prompts paused after compaction when another prompt is queued during compaction", async () => {
    const seen: string[] = [];
    const notices: string[] = [];
    const session = new SessionController({
      agent: {
        async runTurn(request, handlers) {
          seen.push(request.prompt);
          if (request.prompt === "aborted-turn") {
            await new Promise<void>((_resolve, reject) => {
              handlers.signal?.addEventListener("abort", () => {
                const error = new Error("aborted");
                error.name = "AbortError";
                reject(error);
              }, { once: true });
            });
          }
          return succeeded();
        },
      },
      persistence: fakePersistence(),
      emit: (event) => {
        if (event.type === "notice") notices.push(event.payload.text);
      },
      sessionId: "sess-compact-old-paused",
    });
    const aborted = session.submit("aborted-turn");
    await vi.waitFor(() => expect(seen).toEqual(["aborted-turn"]));
    session.enqueue("old-paused");
    session.abort();
    expect((await aborted).status).toBe("aborted");
    seedCompactableHistory(session);
    const summary = deferredSummary();
    const streamSpy = vi.spyOn(router, "streamWithProvider").mockImplementationOnce(() => summary.promise);
    try {
      const compacting = session.compact();
      await vi.waitFor(() => expect(streamSpy).toHaveBeenCalledTimes(1));
      await submitComposerPrompt(compactionServices(session), "new-during-compact");
      summary.resolve({
        text: "## Work done\nSummarized.\n## Current state and next steps\nContinue.",
        provider: "nvidia",
        model: "test-model",
        finishReason: "stop",
      });
      await compacting;
      expect(seen).toEqual(["aborted-turn"]);
      expect(session.queued()).toEqual(["old-paused", "new-during-compact"]);
      expect(notices.some((text) => text.includes("queued prompts paused"))).toBe(true);
    } finally {
      streamSpy.mockRestore();
      session.dispose();
    }
  });

  it.each(["queue", "steer"] as const)("preserves explicit %s mode during automatic compaction", async delivery => {
    const session = buildSession();
    const enqueue = vi.spyOn(session, "enqueue");
    vi.spyOn(session, "getState").mockReturnValue({ ...session.getState(), running: true, compacting: true, followUpMode: delivery });
    await submitComposerPrompt(compactionServices(session), "wait for compaction");
    expect(enqueue).toHaveBeenCalledWith("wait for compaction", { delivery });
    session.dispose();
  });
});

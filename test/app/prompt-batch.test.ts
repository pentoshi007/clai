import { expect, it, vi } from "vitest";
import { createTurnOutcome } from "../../src/agent/turn-outcome.js";
import { SessionPromptQueue } from "../../src/app/controllers/session-prompt-queue.js";
import type { PersistedQueuedPrompt } from "../../src/app/ports/persistence-port.js";
import { createCompositionRoot } from "../../src/ui-core/bootstrap/composition-root.js";
import { submitComposerPrompt } from "../../src/ui-core/composer/submit-composer-prompt.js";

const outcome = createTurnOutcome({ status: "succeeded", answer: "done", steps: 1, remainingCriteria: [] });

it("keeps a follow-up entered during automatic compaction in the next steering batch", async () => {
  const batches: string[][] = [];
  const prompts: string[] = [];
  const services = createCompositionRoot({
    noHistory: true,
    agent: {
      async runTurn(request, handlers) {
        prompts.push(request.prompt);
        if (prompts.length > 1) return outcome;
        handlers.onEvent({ type: "compaction-start", id: "compact", beforeTokens: 100 });
        await vi.waitFor(() => expect(services.session.getState().compacting).toBe(true));
        await submitComposerPrompt(services, "first");
        handlers.onEvent({ type: "compaction-completed", id: "compact", summary: "shorter", beforeTokens: 100,
          afterTokens: 40, contextScope: "assembled-request" });
        await vi.waitFor(() => expect(services.session.getState().compacting).toBe(false));
        await submitComposerPrompt(services, "second");
        await submitComposerPrompt(services, "third");
        const batch = request.steering?.claim();
        batches.push(batch?.entries.map(entry => entry.text) ?? []);
        batch?.settle();
        return outcome;
      },
    },
  });
  try {
    await services.session.submit("active");
    await services.session.drain();
    expect(batches).toEqual([["first", "second", "third"]]);
    expect(prompts).toEqual(["active"]);
    expect(services.session.queued()).toEqual([]);
  } finally {
    services.dispose();
  }
});

it("submits a single FIFO snapshot, retaining all IDs until acceptance and excluding later arrivals", async () => {
  let stored: readonly PersistedQueuedPrompt[] = [];
  const prompts: string[] = [];
  const displays: (string | null | undefined)[] = [];
  const queue = new SessionPromptQueue({
    isRunning: () => false, abort: vi.fn(), notice: vi.fn(), notifyState: vi.fn(),
    save: entries => { stored = entries; },
    async runTurn(prompt, options) {
      prompts.push(prompt);
      displays.push(options?.displayPrompt);
      if (prompts.length === 1) {
        queue.enqueue("later");
        expect(stored.map(entry => entry.id)).toEqual([1, 2, 3, 4]);
      }
      options?.onSubmitted?.();
      options?.onSubmitted?.();
      if (prompts.length === 1) expect(stored.map(entry => entry.id)).toEqual([4]);
      return { status: "completed", outcome, finalAnswer: "done" };
    },
  });
  queue.enqueue("one", { displayPrompt: "first" });
  queue.enqueue("two");
  queue.enqueue("two");
  expect(await queue.drain()).toHaveLength(2);
  expect(prompts).toEqual(["one\n\ntwo\n\ntwo", "later"]);
  expect(displays[0]).toBe("first\n\ntwo\n\ntwo");
  expect(stored).toEqual([]);
});

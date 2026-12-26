import { describe, expect, it, vi } from "vitest";
import { SessionPromptQueue } from "../../src/app/controllers/session-prompt-queue.js";
import type { SteerEntry } from "../../src/agent/turn/steering.js";
import type { PersistedQueuedPrompt } from "../../src/app/ports/persistence-port.js";

function harness(stored: readonly PersistedQueuedPrompt[] = []) {
  let store = stored;
  const accepted = vi.fn<(entry: SteerEntry) => void>();
  const abort = vi.fn();
  const queue = new SessionPromptQueue({
    isRunning: () => true, abort, notifyState: vi.fn(), notice: vi.fn(),
    runTurn: async () => { throw new Error("Unexpected queue drain"); },
    load: () => store, save: (entries) => { store = entries; },
  });
  queue.rebind();
  const inbox = queue.beginSteering(accepted);
  return { queue, inbox, accepted, abort, store: () => store, steer: (text: string) => queue.enqueue(text, { delivery: "steer" }) };
}

describe("session prompt queue steering", () => {
  it("reserves a FIFO batch for the request while keeping it on disk, apart from ordinary queue entries", () => {
    const h = harness();
    h.steer("first");
    h.queue.enqueue("ordinary");
    h.steer("second");
    h.queue.enqueue("explicit", { delivery: "queue" });
    const batch = h.inbox.claim()!;
    expect(batch.entries.map(e => e.text)).toEqual(["first", "second"]);
    expect(h.inbox.pending()).toBe(false);
    expect(h.queue.snapshot()).toEqual(["first", "ordinary", "second", "explicit"]);
    expect(h.store().map(e => e.text)).toEqual(["first", "ordinary", "second", "explicit"]);
    h.steer("third");
    expect(h.inbox.pending()).toBe(true);
    batch.release();
    const retry = h.inbox.claim()!;
    expect(retry.entries.map(e => e.id)).toEqual([1, 3, 5]);
    batch.settle();
    retry.settle();
    retry.settle();
    retry.release();
    expect(h.accepted.mock.calls.map(([e]) => e.id)).toEqual([1, 3, 5]);
    expect(h.store()).toEqual([{ id: 2, text: "ordinary" }, { id: 4, text: "explicit" }]);
  });

  it("isolates a stale acceptance after a session switches, even if durable IDs collide", () => {
    const h = harness();
    h.steer("unsent");
    const stale = h.inbox.claim()!;
    h.queue.rebind();
    const next = h.queue.beginSteering(h.accepted);
    h.steer("new turn");
    h.inbox.dispose();
    stale.settle();
    expect(h.accepted).not.toHaveBeenCalled();
    expect(h.inbox.claim()).toBeUndefined();
    expect(next.claim()?.entries.map(e => e.text)).toEqual(["new turn"]);
    expect(h.store().map(e => e.text)).toEqual(["unsent", "new turn"]);
  });

  it("turns unsubmitted reservations into ordinary prompts on turn end or restore", () => {
    const h = harness();
    h.steer("unsent");
    const batch = h.inbox.claim()!;
    h.inbox.dispose();
    expect(h.queue.snapshot()).toEqual(["unsent"]);
    expect(h.queue.beginSteering(h.accepted).pending()).toBe(false);
    batch.settle();
    const restored = harness(h.store());
    expect(restored.inbox.claim()).toBeUndefined();
    expect(restored.queue.snapshot()).toEqual(["unsent"]);
  });

  it("holds a batch for turn setup until the blocking prompt is edited or removed", () => {
    const h = harness();
    h.steer("attach image");
    h.steer("plain steer");
    const b = h.inbox.claim()!;
    b.keepQueued(b.entries[0]!.id);
    b.settle();
    expect(h.inbox.pending()).toBe(false);
    expect(h.accepted).not.toHaveBeenCalled();
    expect(h.queue.snapshot()).toEqual(["attach image", "plain steer"]);
    expect(h.store()).toEqual([{ id: 1, text: "attach image" }, { id: 2, text: "plain steer" }]);
    h.queue.edit(0, "edited text");
    expect(h.inbox.claim()?.entries.map(entry => entry.text)).toEqual(["edited text", "plain steer"]);
  });

  it("does not let edit, drop, or send-now act on an already dispatched copy", () => {
    const h = harness();
    h.steer("same");
    const frozen = h.inbox.claim()!;
    expect(h.queue.take(0)).toBeUndefined();
    h.queue.sendNow(0);
    h.queue.remove(0);
    h.queue.edit(0, "too late");
    h.steer("same");
    h.steer("third");
    h.queue.remove(0);
    h.queue.reorder(2, 0);
    expect(h.queue.snapshot()).toEqual(["same", "same", "third"]);
    h.queue.reorder(2, 1);
    h.queue.edit(1, "third edited");
    expect(h.queue.take(2)).toBe("same");
    h.steer("same edited");
    frozen.settle();
    expect(h.abort).not.toHaveBeenCalled();
    expect(h.accepted.mock.calls.map(([e]) => e.text)).toEqual(["same"]);
    expect(h.inbox.claim()?.entries.map(({ id, text }) => [id, text])).toEqual([[3, "third edited"], [2, "same edited"]]);
  });

  it("announces only steer arrivals, never an ordinary or internal priority prompt", () => {
    const h = harness();
    const listener = vi.fn();
    const unsubscribe = h.inbox.subscribe(listener);
    h.queue.enqueuePriority("internal");
    h.queue.enqueue("ordinary");
    expect(listener).not.toHaveBeenCalled();
    h.steer("steer");
    expect(listener).toHaveBeenCalledOnce();
    unsubscribe();
    h.inbox.dispose();
    h.steer("too late");
    expect(listener).toHaveBeenCalledOnce();
    expect(h.queue.snapshot()).toEqual(["internal", "ordinary", "steer", "too late"]);
  });
});

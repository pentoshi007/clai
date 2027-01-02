import { describe, expect, it } from "vitest";
import type { SubagentManager } from "../../src/agent/subagents/manager.js";
import { SessionSubagents } from "../../src/app/controllers/session-subagents.js";

type Status = "completed" | "aborted" | "error";

interface PendingRun {
  readonly id: string;
  readonly attempt: number;
  readonly role?: string;
  reviewState?: string;
}

function harness(options: { readonly consume?: boolean; readonly promote?: boolean; readonly status?: Status } = {}) {
  const listeners = new Set<() => void>();
  const pending: PendingRun[] = [];
  let turns = 0;
  let busy = false;
  const manager = {
    parentSessionId: "parent-session",
    enabled: true,
    capacity: 6,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    pendingResults: () => [...pending],
    pendingMail: () => [],
    orchestrationSummary: () => ({ phase: "testing", activeReviewKey: "r-1:1", queuedReviews: 0, liveChildren: 1, freeSlots: 5, pendingPartitions: 0 }),
  };
  const delivery = new SessionSubagents({
    sessionId: () => manager.parentSessionId,
    isBusy: () => busy,
    hasQueuedWork: () => false,
    continueQueue: async () => undefined,
    hackerOrchestration: () => true,
    runTurn: async () => {
      busy = true;
      turns += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (options.consume) pending.shift();
      if (options.promote && pending[0]) pending[0].reviewState = "in_review";
      busy = false;
      return { status: options.status ?? "completed" };
    },
    notifyState: () => undefined,
  });
  delivery.bind(manager as unknown as SubagentManager);
  const notify = async () => {
    for (const listener of listeners) listener();
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  const add = (id: string, reviewState = "in_review") => pending.push({ id, attempt: 1, role: "hacker_tester", reviewState });
  return { delivery, pending, add, notify, turns: () => turns };
}

describe("subagent wake turns", () => {
  it("does not wake again for a review the parent already saw when siblings only report progress", async () => {
    const h = harness();
    h.add("r-1");
    h.delivery.activate();
    await h.notify();
    expect(h.turns()).toBe(1);
    for (let tick = 0; tick < 10; tick += 1) await h.notify();
    expect(h.turns()).toBe(1);
  });

  it("wakes again when the next queued review becomes active or a new result arrives", async () => {
    const h = harness({ consume: true, promote: true });
    h.add("r-1");
    h.add("r-2", "queued");
    h.delivery.activate();
    await h.notify();
    await h.notify();
    expect(h.turns()).toBe(2);
    h.add("r-3");
    await h.notify();
    expect(h.turns()).toBe(3);
  });

  it("keeps waking while each wake delivers something, then stops", async () => {
    const h = harness({ consume: true });
    h.add("r-1");
    h.add("r-2");
    h.delivery.activate();
    await h.notify();
    await h.notify();
    expect(h.turns()).toBe(2);
    expect(h.pending).toHaveLength(0);
  });

  it("stops after two wakes that deliver nothing until the user acts again", async () => {
    const h = harness();
    for (const id of ["r-1", "r-2", "r-3"]) {
      h.add(id);
      if (id === "r-1") h.delivery.activate();
      await h.notify();
    }
    expect(h.turns()).toBe(2);
    h.delivery.activate();
    await h.notify();
    expect(h.turns()).toBe(3);
  });

  it("stops after a failed wake turn", async () => {
    const h = harness({ status: "error" });
    h.add("r-1");
    h.delivery.activate();
    await h.notify();
    h.add("r-2");
    await h.notify();
    expect(h.turns()).toBe(1);
  });
});

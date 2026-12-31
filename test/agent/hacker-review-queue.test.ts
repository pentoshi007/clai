import { afterEach, describe, expect, it } from "vitest";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import { SubagentInbox } from "../../src/agent/turn/subagent-inbox.js";
import type { SubagentAssignment, SubagentWorkerInput } from "../../src/agent/subagents/types.js";
import type { ChatMessage } from "../../src/types.js";

const managers: SubagentManager[] = [];
const tick = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

afterEach(async () => {
  for (const manager of managers.splice(0)) manager.dispose();
  await tick();
});

const REPORT = [
  "Status: complete", "## Summary", "Tested.", "## Findings", "No findings", "## Coverage", "All tested",
  "## Files", "runs/x/notes.md", "## Debrief", "FALSIFIED_CLAIMS: []", "OBSERVED_DELTAS: []", "ADJACENT_PIVOTS: []",
  "SPINOFF_SURFACES: []", "CREATED_FILES: []",
].join("\n");

let counter = 0;

function controlled() {
  const work: { input: SubagentWorkerInput; resolve: (report: string) => void }[] = [];
  const manager = new SubagentManager(`queue-parent-${++counter}`, {
    worker: (input) => new Promise<string>((resolve) => { work.push({ input, resolve }); }),
  });
  managers.push(manager);
  manager.setEnabled(true);
  return { manager, work };
}

function assignment(priority: number, title: string): SubagentAssignment {
  return {
    title, prompt: `Test ${title}`, cwd: "/tmp", provider: "openai", model: "test", role: "hacker_tester",
    targetDir: "/tmp", reviewPriority: priority as 0 | 1 | 2 | 3,
    targetScope: {
      surfaceIds: [`S-${title}`], hosts: [`${title}.example.test`], routePrefixes: ["/"], vulnFamilies: ["idor"],
      accountIds: [], leaseMode: "read_only", requiresBrowser: false, requiresOtpMail: false,
    },
  };
}

async function settleAll(manager: SubagentManager, work: { resolve: (report: string) => void }[], ids: string[]) {
  for (const id of ids) {
    const index = work.findIndex((entry) => entry.input.run.id === id);
    work[index]!.resolve(REPORT);
  }
  for (const id of ids) await settled(manager, id);
}

async function settled(manager: SubagentManager, id: string) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const run = manager.get(id);
    if (run && run.status !== "running" && run.status !== "stopping") return run;
    await tick();
  }
  throw new Error("child did not settle");
}

describe("hacker serial review queue", () => {
  it("delivers one review at a time in priority order and unlocks the next after acknowledgement", async () => {
    const { manager, work } = controlled();
    const low = manager.start(assignment(2, "low"));
    const urgent = manager.start(assignment(0, "urgent"));
    const high = manager.start(assignment(1, "high"));
    await tick();
    await settleAll(manager, work, [low.id, urgent.id, high.id]);
    const messages: ChatMessage[] = [];
    const inbox = new SubagentInbox(manager, manager.parentSessionId, messages, { hackerMode: true });
    const estimate = { maxRequestTokens: 1_000_000, estimateTokens: () => 0 };
    const first = inbox.prepare(estimate);
    expect(first).toHaveLength(1);
    expect(first[0]!.id).toBe(urgent.id);
    expect(first[0]!.message.content).toContain("ORCHESTRATION STATE: active_review=1/1");
    inbox.acknowledge(first, [first[0]!.message]);
    expect(inbox.prepare(estimate)[0]!.id).toBe(urgent.id);
    expect(messages.filter((message) => message.subagentReceipt?.id === urgent.id)).toHaveLength(1);
    expect(await inbox.beforeFinal()).toBe(false);
    manager.completeReview(urgent.id, 1, "accepted");
    const second = inbox.prepare(estimate);
    expect(second).toHaveLength(1);
    expect(second[0]!.id).toBe(high.id);
    inbox.acknowledge(second, [second[0]!.message]);
    manager.markReviewFollowup(high.id, 1);
    const third = inbox.prepare(estimate);
    expect(third).toHaveLength(1);
    expect(third[0]!.id).toBe(low.id);
  });

  it("keeps batch delivery for developer sessions", async () => {
    const { manager, work } = controlled();
    const first = manager.start(assignment(2, "a"));
    const second = manager.start(assignment(0, "b"));
    await tick();
    await settleAll(manager, work, [first.id, second.id]);
    const inbox = new SubagentInbox(manager, manager.parentSessionId, [], { hackerMode: false });
    const deliveries = inbox.prepare({ maxRequestTokens: 1_000_000, estimateTokens: () => 0 });
    expect(deliveries).toHaveLength(2);
  });

  it("delivers urgent mail immediately while a review is pending and defers normal mail", async () => {
    const { manager, work } = controlled();
    const run = manager.start(assignment(2, "mail"));
    await tick();
    work[0]!.input.sendToMain?.("auth_revoked: cookie died", "urgent");
    work[0]!.input.sendToMain?.("routine note");
    work[0]!.resolve(REPORT);
    await settled(manager, run.id);
    const messages: ChatMessage[] = [];
    const inbox = new SubagentInbox(manager, manager.parentSessionId, messages, { hackerMode: true });
    const deliveries = inbox.prepare({ maxRequestTokens: 1_000_000, estimateTokens: () => 0 });
    expect(deliveries).toHaveLength(1);
    const contents = messages.map((message) => message.content).join("\n");
    expect(contents).toContain("auth_revoked: cookie died");
    expect(contents).not.toContain("routine note");
  });
});

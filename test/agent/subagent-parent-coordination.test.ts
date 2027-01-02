import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SubagentManager, type SubagentWorkspaceOps } from "../../src/agent/subagents/manager.js";
import * as modelChain from "../../src/agent/subagents/model-chain.js";
import { normalizeScope } from "../../src/agent/subagents/scope.js";
import { SubagentInbox } from "../../src/agent/turn/subagent-inbox.js";
import type { ChatMessage } from "../../src/types.js";
import type { SubagentWorkerInput, SubagentWorkspace } from "../../src/agent/subagents/types.js";

const cwd = resolve("/repo");
const HELD = `Status: partial
## Summary
Changed the login check.
## Changes
- src/auth/login.ts: validates the token.
## Verification
Not run.
## Handoff
Run the tests.`;

const managers: SubagentManager[] = [];
const releases: (() => void)[] = [];
const settle = async () => { for (let index = 0; index < 12; index += 1) await Promise.resolve(); await new Promise((done) => setTimeout(done, 0)); };

afterEach(async () => {
  vi.restoreAllMocks();
  for (const manager of managers.splice(0)) manager.dispose();
  for (const release of releases.splice(0)) release();
  await settle();
});

const workspaces: SubagentWorkspaceOps = {
  prepare: async ({ id }): Promise<SubagentWorkspace> => ({
    isolation: "worktree", source: cwd, checkout: join("/data/worktrees", id), cwd: join("/data/worktrees", id), base: "a".repeat(40),
  }),
  integrate: async () => ({ status: "held", files: [{ path: "src/auth/login.ts", change: "modified" }] }),
  remove: async () => undefined,
  available: async () => true,
};

function setup() {
  const work: { input: SubagentWorkerInput; resolve: (report: string) => void }[] = [];
  const manager = new SubagentManager("parent", {
    workspaces,
    worker: (input) => new Promise((done, reject) => {
      work.push({ input, resolve: done });
      releases.push(() => reject(new Error("cleanup")));
    }),
  });
  managers.push(manager);
  manager.setEnabled(true);
  const start = (title: string) => manager.start({ title, prompt: `Inspect ${title}`, cwd, provider: "openai", model: "test" });
  const messages: ChatMessage[] = [{ role: "system", content: "Stable prefix" }, { role: "user", content: "Do it" }];
  return { manager, work, start, messages };
}

const acknowledge = (manager: SubagentManager) => {
  for (const run of manager.pendingResults()) manager.acknowledgeResult(run.id, run.attempt);
};

describe("parent waits and follow-ups", () => {
  it("waits for running siblings instead of returning an already delivered result", async () => {
    const { manager, work, start } = setup();
    const first = start("first");
    const second = start("second");
    await settle();
    work[0]!.resolve("First report");
    await manager.wait(first.id);
    acknowledge(manager);
    const next = manager.waitAny([first.id, second.id]);
    await settle();
    work[1]!.resolve("Second report");
    expect(await next).toMatchObject({ id: second.id, status: "completed" });
  });

  it("still returns a delivered result when nothing else is running", async () => {
    const { manager, work, start } = setup();
    const only = start("only");
    await settle();
    work[0]!.resolve("Only report");
    await manager.wait(only.id);
    acknowledge(manager);
    expect(await manager.waitAny([only.id])).toMatchObject({ id: only.id, status: "completed" });
  });

  it("keeps waiting for live children when another is paused on request", async () => {
    const { manager, work, start, messages } = setup();
    const inbox = new SubagentInbox(manager, "parent", messages);
    const paused = start("paused");
    start("running");
    await settle();
    let finished: boolean | undefined;
    const before = inbox.beforeFinal().then((value) => { finished = value; });
    await settle();
    manager.pause(paused.id);
    work[0]!.resolve({ status: "paused", reason: "requested", elapsedMs: 1, toolCalls: 0, recentCalls: [] } as unknown as string);
    await settle();
    expect(finished).toBeUndefined();
    work[1]!.resolve("Running report");
    await before;
    expect(finished).toBe(true);
  });

  it("queues a follow-up while capacity is full and dispatches it when a slot frees", async () => {
    const { manager, work, start } = setup();
    manager.setCapacity(2);
    const busy = start("busy");
    start("other");
    await settle();
    manager.send(busy.id, { text: "Also check the routes" });
    manager.setCapacity(1);
    work[0]!.resolve("Busy report");
    await settle();
    expect(manager.pendingMail()).toEqual([]);
    expect(manager.get(busy.id)!.inbox).toHaveLength(1);
    expect(manager.get(busy.id)!.queuedAt).toBeDefined();
    work[1]!.resolve("Other report");
    await settle();
    expect(work).toHaveLength(3);
    expect(manager.get(busy.id)).toMatchObject({ attempt: 2, status: "running" });
  });

  it("tells the parent when a queued message cannot start a new attempt", async () => {
    const { manager, work, start } = setup();
    const busy = start("busy");
    await settle();
    manager.send(busy.id, { text: "Also check logout" });
    vi.spyOn(modelChain, "subagentModelChainBlocked").mockReturnValueOnce(true);
    work[0]!.resolve("Busy report");
    await settle();
    expect(manager.pendingMail().map((mail) => mail.message.text).join("\n")).toContain("could not start");
    expect(manager.get(busy.id)!.queuedAt).toBeUndefined();
    expect(manager.get(busy.id)!.inbox).toHaveLength(1);
  });

  it("does not re-nag later turns about a pause the parent already received", async () => {
    const { manager, work, start, messages } = setup();
    const run = start("budget");
    await settle();
    work[0]!.resolve({ status: "paused", reason: "tool_calls", elapsedMs: 1, toolCalls: 9, recentCalls: [] } as unknown as string);
    await manager.wait(run.id);
    const first = new SubagentInbox(manager, "parent", messages);
    first.acknowledge(first.prepare({ maxRequestTokens: 100_000, estimateTokens: () => 0 }));
    expect(manager.get(run.id)!.resultAcknowledged).toBe(true);
    expect(await new SubagentInbox(manager, "parent", messages).beforeFinal()).toBe(false);
  });

  it.each(["paused", "stopped"] as const)("does not push the parent to merge a %s child's unfinished changes", async (outcome) => {
    const { manager, work, messages } = setup();
    const inbox = new SubagentInbox(manager, "parent", messages);
    const run = manager.start({ title: "auth", prompt: "Fix auth", cwd, provider: "openai", model: "test", mode: "implement", scope: normalizeScope(["src/auth"], cwd) });
    await vi.waitFor(() => expect(work[0]).toBeDefined(), { timeout: 10_000 });
    if (outcome === "stopped") manager.stop(run.id, undefined, "user");
    work[0]!.resolve(outcome === "paused" ? { status: "paused", reason: "requested", elapsedMs: 1, toolCalls: 1, recentCalls: [] } as unknown as string : HELD);
    await vi.waitFor(() => expect(manager.get(run.id)?.integration?.status).toBe("held"), { timeout: 10_000 });
    expect(manager.get(run.id)).toMatchObject({ status: outcome, integration: { status: "held" } });
    acknowledge(manager);
    await inbox.beforeFinal();
    expect(messages.map((message) => message.content).join("\n")).not.toContain("not merged yet");
  });

  it("reminds a turn woken by an undelivered result about its unmerged changes", async () => {
    const { manager, work, messages } = setup();
    const run = manager.start({ title: "auth", prompt: "Fix auth", cwd, provider: "openai", model: "test", mode: "implement", scope: normalizeScope(["src/auth"], cwd) });
    await vi.waitFor(() => expect(work[0]).toBeDefined(), { timeout: 10_000 });
    work[0]!.resolve(HELD);
    await manager.wait(run.id);
    const woken = new SubagentInbox(manager, "parent", messages);
    woken.acknowledge(woken.prepare({ maxRequestTokens: 100_000, estimateTokens: () => 0 }));
    expect(await woken.beforeFinal()).toBe(true);
    expect(messages.at(-1)!.content).toContain("not merged yet");
  });

  it("reminds the parent once about unmerged changes before finishing", async () => {
    const { manager, work, messages } = setup();
    const inbox = new SubagentInbox(manager, "parent", messages);
    const run = manager.start({ title: "auth", prompt: "Fix auth", cwd, provider: "openai", model: "test", mode: "implement", scope: normalizeScope(["src/auth"], cwd) });
    await vi.waitFor(() => expect(work[0]).toBeDefined(), { timeout: 10_000 });
    work[0]!.resolve(HELD);
    await manager.wait(run.id);
    acknowledge(manager);
    expect(await inbox.beforeFinal()).toBe(true);
    expect(messages.at(-1)!.content).toContain(run.id);
    expect(messages.at(-1)!.content).toContain("subagent.integrate");
    expect(await inbox.beforeFinal()).toBe(false);
    expect(await new SubagentInbox(manager, "parent", messages).beforeFinal()).toBe(false);
  });
});

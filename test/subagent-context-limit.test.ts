import { afterEach, describe, expect, it } from "vitest";
import { SubagentManager } from "../src/agent/subagents/manager.js";
import { subagentContextLimit } from "../src/agent/subagents/context-limit.js";
import type { SubagentAssignment, SubagentWorkerInput } from "../src/agent/subagents/types.js";
import { restoreSubagentRun, sanitizeSubagentRun } from "../src/store/subagents.js";
import { createSubagentPagerSource } from "../src/ui-core/rendering/subagent-source.js";

const assignment: SubagentAssignment = { title: "Investigate", prompt: "Read the implementation", cwd: "/tmp", provider: "openai", model: "test" };
const managers: SubagentManager[] = [];
const settle: (() => void)[] = [];

function controlled() {
  const work: SubagentWorkerInput[] = [];
  const manager = new SubagentManager("parent", {
    worker: (input) => new Promise<string>((resolve) => { work.push(input); settle.push(() => resolve("Settled")); }),
  });
  managers.push(manager);
  manager.setEnabled(true);
  return { manager, work };
}
const tick = async () => { for (let i = 0; i < 4; i += 1) await Promise.resolve(); };

afterEach(() => {
  for (const resolve of settle.splice(0)) resolve();
  for (const manager of managers.splice(0)) manager.dispose();
});

describe("subagent context limit", () => {
  it("defaults to the active model's limit and applies an override to that subagent only", async () => {
    const { manager, work } = controlled();
    const first = manager.start(assignment);
    const second = manager.start({ ...assignment, prompt: "Read the tests" });
    await tick();
    const fallback = subagentContextLimit("openai", "test");
    expect(work[0]!.contextLimitTokens?.()).toBeUndefined();
    manager.setContextLimit(first.id, 64_000);
    expect(work[0]!.contextLimitTokens?.()).toBe(64_000);
    expect(work[1]!.contextLimitTokens?.()).toBeUndefined();
    expect(manager.get(second.id)?.contextLimitTokens).toBeUndefined();
    expect(subagentContextLimit("openai", "test", 64_000)).toBe(64_000);
    manager.setContextLimit(first.id, undefined);
    expect(work[0]!.contextLimitTokens?.()).toBeUndefined();
    expect(subagentContextLimit("openai", "test", manager.get(first.id)?.contextLimitTokens)).toBe(fallback);
  });

  it("rejects limits below the minimum", () => {
    const { manager } = controlled();
    const run = manager.start(assignment);
    expect(() => manager.setContextLimit(run.id, 10)).toThrow();
  });

  it("publishes live context usage from the worker", async () => {
    const { manager, work } = controlled();
    const run = manager.start(assignment);
    await tick();
    work[0]!.noteContextTokens?.(12_345);
    expect(manager.get(run.id)?.contextTokens).toBe(12_345);
  });

  it("exposes the usage and an editor through the subagent pager source", async () => {
    const { manager } = controlled();
    const run = manager.start(assignment);
    const source = createSubagentPagerSource(manager, run.id);
    try {
      expect(source.contextLimit?.usage()).toMatchObject({ tokens: 0, custom: false });
      source.contextLimit?.set(50_000);
      expect(source.contextLimit?.usage()).toEqual({ tokens: 0, limit: 50_000, custom: true });
    } finally {
      source.dispose();
    }
  });

  it("keeps the override and usage through sanitize and restore", () => {
    const { manager } = controlled();
    const run = manager.start(assignment);
    manager.setContextLimit(run.id, 80_000);
    const saved = sanitizeSubagentRun({ ...manager.get(run.id)!, contextTokens: 4_000 });
    expect(saved).toMatchObject({ contextLimitTokens: 80_000, contextTokens: 4_000 });
    expect(restoreSubagentRun(JSON.parse(JSON.stringify(saved)), "parent")).toMatchObject({ contextLimitTokens: 80_000, contextTokens: 4_000 });
    expect(restoreSubagentRun({ ...JSON.parse(JSON.stringify(saved)), contextLimitTokens: 5 }, "parent")).toBeUndefined();
  });
});

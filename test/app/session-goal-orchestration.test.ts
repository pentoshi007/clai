import { afterEach, describe, expect, it, vi } from "vitest";
import { createTurnOutcome } from "../../src/agent/turn-outcome.js";
import { SessionController } from "../../src/app/controllers/session-controller.js";
import { SessionSubagents } from "../../src/app/controllers/session-subagents.js";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import { useSubagentProject } from "../helpers/subagent-project-hooks.js";

const projectCwd = useSubagentProject();
const sessions: SessionController[] = [];
const flush = async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
};

afterEach(async () => {
  for (const session of sessions.splice(0)) session.dispose();
  await flush();
});

describe("SessionSubagents pendingWake", () => {
  it("reports pendingWake only when a wake is owed while busy and clears after drain", async () => {
    let resolveWorker!: (report: string) => void;
    const manager = new SubagentManager("wake-flag-parent", {
      worker: () => new Promise<string>((resolve) => { resolveWorker = resolve; }),
    });
    manager.setEnabled(true);
    let busy = true;
    const runTurn = vi.fn(async () => ({ status: "completed" as const }));
    const delivery = new SessionSubagents({
      sessionId: () => "wake-flag-parent",
      isBusy: () => busy,
      hasQueuedWork: () => false,
      continueQueue: async () => undefined,
      runTurn,
      notifyState: () => undefined,
    });
    delivery.bind(manager);
    delivery.activate();

    manager.start({ title: "Inspect", prompt: "Inspect code", cwd: projectCwd, provider: "openai", model: "test" });
    await flush();
    resolveWorker("Status: complete\n## Findings\nDone\n## Evidence\nsrc/a.ts:1\n## Next steps\nNone\n## Coverage gaps\nNone");
    await flush();

    expect(delivery.pendingWake).toBe(true);
    expect(delivery.pendingDelivery).toBeUndefined();
    expect(runTurn).not.toHaveBeenCalled();

    busy = false;
    delivery.scheduleWake();
    expect(delivery.pendingDelivery).toBeDefined();
    await delivery.pendingDelivery;

    expect(runTurn).toHaveBeenCalledOnce();
    expect(delivery.pendingWake).toBe(false);
    delivery.dispose();
    manager.dispose();
  });
});

describe("/goal with orchestration in both identities", () => {
  it.each(["developer", "hacker"] as const)("keeps /goal active across %s orchestration turns without losing subagent delivery", async (identity) => {
    const prompts: string[] = [];
    const session = new SessionController({
      sessionId: `goal-orch-${identity}-${Date.now()}`,
      identity,
      provider: "openai",
      model: "test-model",
      emit: () => undefined,
      agent: {
        async runTurn(prompt) {
          prompts.push(prompt);
          return createTurnOutcome({ status: "succeeded", answer: "done", steps: 1, remainingCriteria: [] });
        },
      },
      persistence: {
        async saveSession() {},
        async loadPlan() { return undefined; },
        async savePlan() {},
        async deletePlan() {},
      },
    });
    sessions.push(session);
    session.setOrchestrationEnabled(true);
    expect(session.subagents.enabled).toBe(true);
    expect(session.setGoal("Finish and verify the task").ok).toBe(true);
    await flush();
    expect(prompts.length).toBeGreaterThanOrEqual(1);
    expect(session.clearGoal()).toBe("Finish and verify the task");
  });
});
